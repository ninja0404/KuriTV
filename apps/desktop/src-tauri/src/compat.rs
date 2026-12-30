use crate::server::Server;
use anyhow::{anyhow, bail, ensure, Context, Result};
use axum::{
    extract::{Path, Request, State},
    http::{header::CONTENT_TYPE, HeaderValue, StatusCode},
    response::{IntoResponse, Response},
};
use serde_json::Value;
use std::{
    collections::VecDeque,
    fs::File,
    io::Seek,
    path::PathBuf,
    process::Stdio,
    sync::{Arc, Mutex, OnceLock},
    time::Duration,
};
use tokio::{io::AsyncReadExt, process::Command, sync::watch};
use tower_http::services::ServeFile;

const SEGMENT: f64 = 4.;
const MIB: u64 = 1024 * 1024;
const NEED_FFMPEG: &str = "兼容播放需要 FFmpeg 和 FFprobe，请安装后重新打开 KuriTV";
const FORMATS: &str = "mov,mp4,m4a,3gp,3g2,mj2,matroska,webm,avi,flv,asf,rm,mpeg,mpegts,mpegvideo,mxf,ogg,dv,gxf,ivf,nut,h264,hevc,av1,yuv4mpegpipe,asf_o,amv,bink,wtv,dvr-ms,vivo,4xm";

#[derive(Default, Clone)]
pub struct Compatibility(Arc<Mutex<Option<Arc<Session>>>>);

struct Session {
    token: String,
    tools: PathBuf,
    dir: tempfile::TempDir,
    input: tokio::sync::Mutex<Input>,
    output: OnceLock<Output>,
    cancel: watch::Sender<bool>,
}

struct Input {
    file: File,
    cached: VecDeque<u32>,
}

enum Output {
    Mp4,
    Hls(f64),
}

fn tool(name: &str) -> String {
    format!("{name}{}", std::env::consts::EXE_SUFFIX)
}

fn tools() -> Result<PathBuf> {
    let path = std::env::var_os("PATH").unwrap_or_default();
    let dirs = std::env::split_paths(&path);
    #[cfg(unix)]
    let dirs = dirs.chain(["/opt/homebrew/bin", "/usr/local/bin", "/usr/bin"].map(PathBuf::from));
    let mut dirs = dirs;
    dirs.find(|dir| {
        dir.is_absolute()
            && dir.join(tool("ffmpeg")).is_file()
            && dir.join(tool("ffprobe")).is_file()
    })
    .context(NEED_FFMPEG)
}

fn segments(duration: f64) -> u32 {
    // A container's audio tail can outlast its last video frame.
    ((duration - 0.25) / SEGMENT).ceil().max(1.) as u32
}

fn playlist(duration: f64) -> String {
    let mut list = String::from("#EXTM3U\n#EXT-X-VERSION:3\n#EXT-X-PLAYLIST-TYPE:VOD\n#EXT-X-TARGETDURATION:5\n#EXT-X-INDEPENDENT-SEGMENTS\n");
    let n = segments(duration);
    for index in 0..n {
        let length = if index + 1 == n {
            duration - f64::from(index) * SEGMENT
        } else {
            SEGMENT
        };
        list.push_str(&format!("#EXTINF:{length:.6},\n{index}.ts\n"));
    }
    list.push_str("#EXT-X-ENDLIST\n");
    list
}

impl Session {
    fn new(token: String, path: PathBuf) -> Result<Self> {
        ensure!(
            token.len() == 32 && token.bytes().all(|c| c.is_ascii_hexdigit()),
            "兼容播放标识无效"
        );
        let meta = path.symlink_metadata().context("本地视频不存在")?;
        ensure!(meta.is_file() && meta.len() > 0, "请选择非空的本地视频文件");
        let file = File::open(path).context("无法打开本地视频")?;
        ensure!(file.metadata()?.is_file(), "请选择本地视频文件");
        Ok(Self {
            token,
            tools: tools()?,
            dir: tempfile::Builder::new()
                .prefix("kuritv-")
                .tempdir()
                .context("无法创建视频临时目录")?,
            input: tokio::sync::Mutex::new(Input {
                file,
                cached: VecDeque::new(),
            }),
            output: OnceLock::new(),
            cancel: watch::channel(false).0,
        })
    }

    fn command(&self, input: &mut Input, probe: bool) -> Result<Command> {
        input.file.rewind().context("无法读取视频文件")?;
        let mut cmd = Command::new(
            self.tools
                .join(tool(if probe { "ffprobe" } else { "ffmpeg" })),
        );
        #[cfg(windows)]
        cmd.creation_flags(0x08000000);
        // Only the selected file descriptor is available to demuxers, never file or network protocols.
        cmd.kill_on_drop(true)
            .stdin(Stdio::from(input.file.try_clone()?))
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .env_remove("FFREPORT")
            .args([
                "-v",
                "error",
                "-max_alloc",
                "268435456",
                "-protocol_whitelist",
                "fd",
                "-format_whitelist",
                FORMATS,
            ]);
        Ok(cmd)
    }

    async fn run(&self, mut cmd: Command, timeout: u64, message: &str) -> Result<Vec<u8>> {
        let mut cancelled = self.cancel.subscribe();
        ensure!(!*cancelled.borrow(), "已取消兼容播放");
        let mut child = cmd.spawn().context(NEED_FFMPEG)?;
        let work = async {
            let mut data = Vec::new();
            const MAX_PROBE: u64 = MIB;
            child
                .stdout
                .take()
                .context("无法读取视频信息")?
                .take(MAX_PROBE)
                .read_to_end(&mut data)
                .await?;
            ensure!(data.len() < MAX_PROBE as usize, "视频轨道信息过大");
            ensure!(child.wait().await?.success(), "{message}");
            Ok(data)
        };
        let result = tokio::select! {
            biased;
            _ = cancelled.changed() => Err(anyhow!("已取消兼容播放")),
            _ = tokio::time::sleep(Duration::from_secs(timeout)) => Err(anyhow!("兼容处理超时，请检查视频文件或更换编码")),
            result = work => result,
        };
        if result.is_err() && child.try_wait()?.is_none() {
            child.kill().await.context("无法结束兼容处理")?;
        }
        result
    }

    async fn prepare(&self) -> Result<&'static str> {
        let mut input = self.input.lock().await;
        let mut cmd = self.command(&mut input, true)?;
        cmd.args([
            "-show_entries",
            "stream=codec_name,codec_type,pix_fmt:stream_disposition=attached_pic:format=duration",
            "-of",
            "json",
            "-i",
            "fd:",
        ]);
        let bytes = self
            .run(
                cmd,
                8,
                "无法识别本地视频，请检查文件或更新支持 fd 输入的 FFmpeg",
            )
            .await?;
        let metadata: Value = serde_json::from_slice(&bytes).context("无法解析视频信息")?;
        let streams = metadata["streams"]
            .as_array()
            .context("没有可播放的视频轨道")?;
        let video = streams
            .iter()
            .find(|s| s["codec_type"] == "video" && s["disposition"]["attached_pic"] != 1)
            .context("没有可播放的视频轨道")?;
        let audio = streams.iter().find(|s| s["codec_type"] == "audio");
        let duration = metadata["format"]["duration"]
            .as_str()
            .and_then(|s| s.parse::<f64>().ok())
            .filter(|n| n.is_finite() && *n > 0. && *n <= 172800.)
            .context("无法确认视频时长，或视频超过 48 小时")?;
        let copy = video["codec_name"] == "h264"
            && video["pix_fmt"] == "yuv420p"
            && audio.is_none_or(|s| s["codec_name"] == "aac")
            && input.file.metadata()?.len() <= 128 * MIB;
        let (output, name) = if copy {
            self.encode(&mut input, None).await?;
            (Output::Mp4, "video.mp4")
        } else {
            tokio::fs::write(self.dir.path().join("index.m3u8"), playlist(duration))
                .await
                .context("无法写入播放列表")?;
            (Output::Hls(duration), "index.m3u8")
        };
        self.output.set(output).map_err(|_| anyhow!("会话已启动"))?;
        drop(input);
        if !copy {
            self.resolve("0.ts").await?;
        }
        Ok(name)
    }

    async fn encode(&self, input: &mut Input, segment: Option<u32>) -> Result<()> {
        let mut cmd = self.command(input, false)?;
        let start = f64::from(segment.unwrap_or(0)) * SEGMENT;
        cmd.args(["-nostdin", "-y", "-threads", "4"]);
        if start > 0. {
            cmd.args(["-ss", &start.to_string()]);
        }
        cmd.args([
            "-i",
            "fd:",
            "-map",
            "0:V:0",
            "-map",
            "0:a:0?",
            "-map_metadata",
            "-1",
            "-map_chapters",
            "-1",
        ]);
        let (name, limit) = if let Some(index) = segment {
            let Some(Output::Hls(duration)) = self.output.get() else {
                bail!("无有效播放列表")
            };
            let length = if index + 1 == segments(*duration) {
                *duration - start
            } else {
                SEGMENT
            };
            let scale = "scale='min(iw,1920)':'min(ih,1080)':force_original_aspect_ratio=decrease:force_divisible_by=2";
            cmd.args(["-t", &length.to_string(), "-vf", scale])
                .args(["-c:v", "libx264", "-pix_fmt", "yuv420p", "-threads:v", "4"])
                .args([
                    "-preset",
                    "ultrafast",
                    "-crf",
                    "21",
                    "-maxrate",
                    "12M",
                    "-bufsize",
                    "18M",
                    "-bf",
                    "0",
                ])
                .args(["-c:a", "aac", "-b:a", "160k", "-ar", "48000", "-ac", "2"])
                .args(["-output_ts_offset", &start.to_string(), "-f", "mpegts"]);
            (format!("{index}.ts"), 24 * MIB)
        } else {
            cmd.args(["-c", "copy", "-movflags", "+faststart", "-f", "mp4"]);
            ("video.mp4".into(), 160 * MIB)
        };
        let partial = self.dir.path().join("render.part");
        cmd.args(["-fs", &limit.to_string()]).arg(&partial);
        self.run(
            cmd,
            20,
            "无法转换视频，请检查文件、剩余空间和 FFmpeg 的 H.264/AAC 编码支持",
        )
        .await?;
        let size = tokio::fs::metadata(&partial).await?.len();
        ensure!(size > 0 && size < limit, "视频转换结果为空或超出大小限制");
        std::fs::rename(partial, self.dir.path().join(name)).context("无法保存兼容文件")?;
        Ok(())
    }

    async fn resolve(&self, file: &str) -> Result<PathBuf> {
        let path = self.dir.path().join(file);
        match (self.output.get(), file) {
            (Some(Output::Mp4), "video.mp4") | (Some(Output::Hls(_)), "index.m3u8") => Ok(path),
            (Some(Output::Hls(d)), _) => {
                let index = file
                    .strip_suffix(".ts")
                    .and_then(|s| s.parse::<u32>().ok())
                    .filter(|&n| n < segments(*d) && format!("{n}.ts") == file)
                    .context("分段编号无效")?;
                let mut input = self.input.lock().await;
                if !input.cached.contains(&index) {
                    if input.cached.len() >= 3 {
                        let first = input.cached[0];
                        std::fs::remove_file(self.dir.path().join(format!("{first}.ts")))
                            .context("无法回收兼容播放缓存")?;
                        input.cached.pop_front();
                    }
                    self.encode(&mut input, Some(index)).await?;
                    input.cached.push_back(index);
                }
                Ok(path)
            }
            _ => bail!("兼容播放路径无效"),
        }
    }
}

impl Compatibility {
    pub fn clear(&self) {
        self.replace(None, None);
    }

    fn get(&self, token: &str) -> Option<Arc<Session>> {
        self.0
            .lock()
            .unwrap()
            .as_ref()
            .filter(|s| s.token == token)
            .cloned()
    }

    pub fn active_dir(&self) -> Option<PathBuf> {
        self.0
            .lock()
            .unwrap()
            .as_ref()
            .map(|s| s.dir.path().to_path_buf())
    }

    fn replace(&self, next: Option<Arc<Session>>, token: Option<&str>) {
        let mut current = self.0.lock().unwrap();
        if token.is_some_and(|t| current.as_ref().is_none_or(|s| s.token != t)) {
            return;
        }
        if let Some(prev) = std::mem::replace(&mut *current, next) {
            prev.cancel.send_replace(true);
        }
    }
}

#[tauri::command]
pub async fn compat_start(
    state: tauri::State<'_, Server>,
    id: String,
    token: String,
) -> Result<String, String> {
    let path = state
        .downloads()
        .await
        .map_err(|e| e.to_string())?
        .path(&id, "media")
        .map_err(|e| e.to_string())?;
    let session = Arc::new(Session::new(token.clone(), path).map_err(|e| e.to_string())?);
    state.compat.replace(Some(session.clone()), None);
    match session.prepare().await {
        Ok(name) if !*session.cancel.borrow() => Ok(format!("compat/{token}/{name}")),
        Ok(_) => Err("已取消兼容播放".into()),
        Err(error) => {
            state.compat.replace(None, Some(&token));
            Err(error.to_string())
        }
    }
}

#[tauri::command]
pub fn compat_stop(state: tauri::State<'_, Server>, token: String) {
    state.compat.replace(None, Some(&token));
}

pub async fn serve(
    State(s): State<Server>,
    Path((token, file)): Path<(String, String)>,
    req: Request,
) -> Response {
    let Some(session) = s.compat.get(&token) else {
        return StatusCode::NOT_FOUND.into_response();
    };
    let path = match session.resolve(&file).await {
        Ok(path) => path,
        Err(e) => return (StatusCode::BAD_REQUEST, e.to_string()).into_response(),
    };
    match ServeFile::new(path).try_call(req).await {
        Ok(mut res) => {
            let mime = match file.as_str() {
                "index.m3u8" => "application/vnd.apple.mpegurl",
                "video.mp4" => "video/mp4",
                _ => "video/mp2t",
            };
            if res.status().is_success() {
                res.headers_mut()
                    .insert(CONTENT_TYPE, HeaderValue::from_static(mime));
            }
            res.into_response()
        }
        Err(_) => StatusCode::NOT_FOUND.into_response(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const TOKEN: &str = "abcdabcdabcdabcdabcdabcdabcdabcd";

    #[test]
    fn playlist_preserves_duration_and_absorbs_short_audio_tails() {
        for (duration, count) in [(0.15, 1), (4., 1), (4.02, 1), (8.38, 3), (14400., 3600)] {
            let list = playlist(duration);
            let lengths: Vec<f64> = list
                .lines()
                .filter_map(|l| l.strip_prefix("#EXTINF:"))
                .map(|s| s.trim_end_matches(',').parse::<f64>().unwrap())
                .collect();
            assert_eq!(lengths.len(), count);
            assert!(lengths.iter().all(|n| *n > 0. && *n <= 4.25));
            assert!((lengths.iter().sum::<f64>() - duration).abs() < 0.000001);
            assert!(list.ends_with("#EXT-X-ENDLIST\n"));
        }
    }

    #[tokio::test]
    async fn scoped_files_and_stale_cancellation() {
        let dir = tempfile::tempdir().unwrap();
        assert!(Session::new("../".into(), dir.path().into()).is_err());
        assert!(Session::new(TOKEN.into(), dir.path().into()).is_err());
        let active = Compatibility::default();
        let session = Arc::new(Session {
            token: TOKEN.into(),
            tools: PathBuf::new(),
            dir,
            input: tokio::sync::Mutex::new(Input {
                file: tempfile::tempfile().unwrap(),
                cached: VecDeque::new(),
            }),
            output: OnceLock::from(Output::Hls(4.)),
            cancel: watch::channel(false).0,
        });
        for file in [
            "../0.ts",
            "1.ts",
            "-1.ts",
            "00.ts",
            "video.mp4",
            "render.part",
        ] {
            assert!(session.resolve(file).await.is_err());
        }
        active.replace(Some(session.clone()), None);
        active.replace(None, Some("stale"));
        assert!(active.get(TOKEN).is_some());
        assert!(!*session.cancel.borrow());
        active.clear();
        assert!(active.get(TOKEN).is_none());
        assert!(*session.cancel.borrow());
    }

    #[tokio::test]
    #[ignore = "Needs FFmpeg and FFprobe with fd, libx264 and sample encoders"]
    async fn real_remux_transcode_and_seek() -> Result<()> {
        let tools = tools()?;
        let temp = tempfile::tempdir()?;
        let input = temp.path().join("伪装视频.mkv");
        std::fs::write(
            &input,
            b"#EXTM3U\n#EXT-X-TARGETDURATION:4\n#EXTINF:4,\nmissing.ts\n#EXT-X-ENDLIST\n",
        )?;
        assert!(Session::new(TOKEN.into(), input)?.prepare().await.is_err());
        let server = Server::start(temp.path().to_owned(), temp.path().join("downloads")).await?;
        let client = reqwest::Client::builder().no_proxy().build()?;
        for (ext, codec, format) in [
            ("mkv", "libx264", "matroska"),
            ("avi", "mpeg4", "avi"),
            ("ts", "mpeg2video", "mpegts"),
            ("flv", "flv", "flv"),
            ("wmv", "wmv2", "asf"),
            ("mov", "libx265", "mov"),
            ("rmvb", "rv20", "rm"),
            ("webm", "libvpx-vp9", "webm"),
        ] {
            let path = temp.path().join(format!("测试 - 视频.{ext}"));
            let mut make = Command::new(tools.join(tool("ffmpeg")));
            make.args([
                "-v",
                "error",
                "-f",
                "lavfi",
                "-i",
                "testsrc2=size=160x96:rate=24",
            ]);
            if matches!(ext, "mkv" | "avi") {
                make.args([
                    "-f",
                    "lavfi",
                    "-i",
                    "anullsrc=r=48000:cl=stereo",
                    "-c:a",
                    "aac",
                ]);
            }
            if ext == "mov" {
                make.args(["-x265-params", "log-level=error:pools=2"]);
            }
            let status = make
                .args(["-t", "13.5", "-c:v", codec, "-threads", "2", "-f", format])
                .arg(&path)
                .status()
                .await?;
            ensure!(status.success(), "测试样本创建失败 {ext}");
            let id = server.downloads().await?.register(&path)?;
            let session = Arc::new(Session::new(
                TOKEN.into(),
                server.downloads().await?.path(&id, "media")?,
            )?);
            server.compat.replace(Some(session.clone()), None);
            let result = session
                .prepare()
                .await
                .with_context(|| format!("启动 {ext}"))?;
            let base = format!("{}/compat/{TOKEN}", server.endpoint);
            let target = if ext == "mkv" {
                assert_eq!(result, "video.mp4");
                "video.mp4"
            } else {
                assert_eq!(result, "index.m3u8");
                let resp = client.get(format!("{base}/{result}")).send().await?;
                assert_eq!(
                    resp.headers()["content-type"],
                    "application/vnd.apple.mpegurl"
                );
                assert!(resp.text().await?.contains("2.ts"));
                "2.ts"
            };
            let url = format!("{base}/{target}");
            let resp = client
                .get(&url)
                .header("Range", "bytes=0-31")
                .send()
                .await?;
            assert_eq!(resp.status(), StatusCode::PARTIAL_CONTENT, "{ext}");
            assert_eq!(resp.bytes().await?.len(), 32);
            let probe = Command::new(tools.join(tool("ffprobe")))
                .args([
                    "-v",
                    "error",
                    "-show_entries",
                    "stream=codec_name:format=duration,start_time",
                    "-of",
                    "json",
                ])
                .arg(session.resolve(target).await?)
                .output()
                .await?;
            let info: Value = serde_json::from_slice(&probe.stdout)?;
            assert_eq!(info["streams"][0]["codec_name"], "h264");
            if matches!(ext, "avi" | "mkv") {
                assert_eq!(info["streams"][1]["codec_name"], "aac");
            }
            let duration = info["format"]["duration"]
                .as_str()
                .unwrap()
                .parse::<f64>()?;
            let start = info["format"]["start_time"]
                .as_str()
                .unwrap()
                .parse::<f64>()?;
            println!("{ext} → {target} start={start:.3}s duration={duration:.3}s");
            if ext == "mkv" {
                assert!((duration - 13.5).abs() < 0.2);
            } else {
                assert!((duration - 4.).abs() < 0.2);
                assert!((start - 9.4).abs() < 0.2);
            }
            if ext == "avi" {
                session.resolve("3.ts").await?;
                session.resolve("1.ts").await?;
                assert!(!session.dir.path().join("0.ts").exists());
                assert_eq!(session.input.lock().await.cached.len(), 3);
                let mut input = session.input.lock().await;
                let mut cmd = session.command(&mut input, false)?;
                cmd.args(["-nostdin", "-re", "-i", "fd:", "-f", "null", "-"]);
                let (result, ()) = tokio::join!(session.run(cmd, 3, "测试视频读取失败"), async {
                    tokio::time::sleep(Duration::from_millis(100)).await;
                    server.compat.clear();
                });
                assert_eq!(result.unwrap_err().to_string(), "已取消兼容播放");
            }
            let cache = session.dir.path().to_owned();
            server.compat.clear();
            drop(session);
            assert_eq!(
                client.get(url).send().await?.status(),
                StatusCode::NOT_FOUND
            );
            assert!(!cache.exists());
        }
        Ok(())
    }
}
