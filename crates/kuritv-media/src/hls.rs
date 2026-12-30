use anyhow::{bail, ensure, Context, Result};
use kuritv_net::{text, validate_remote};
use regex::Regex;
use reqwest::Client;
use std::sync::LazyLock;
use url::Url;

static URI: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r#"(?:[:,]|SERVER-)\s*URI="([^"]+)""#).unwrap());

pub fn rewrite(
    base: &Url,
    body: &str,
    mut convert: impl FnMut(Url) -> Result<String>,
) -> Result<String> {
    let body = body.trim_start_matches('\u{feff}').trim_start();
    ensure!(
        body.lines().next().map(str::trim) == Some("#EXTM3U"),
        "视频地址未返回 HLS 播放列表"
    );
    let mut out = String::with_capacity(body.len());
    for raw in body.lines() {
        let line = raw.trim();
        if !line.is_empty() && !line.starts_with('#') {
            out.push_str(&convert(base.join(line)?)?);
        } else if let Some(href) = line
            .strip_prefix("#EXT-X-")
            .and_then(|_| URI.captures(line)?.get(1))
        {
            out.push_str(&line[..href.start()]);
            out.push_str(&convert(base.join(href.as_str())?)?);
            out.push_str(&line[href.end()..]);
        } else {
            out.push_str(line);
        }
        out.push('\n');
        ensure!(out.len() <= 16 * 1024 * 1024, "展开后的播放清单过大");
    }
    Ok(out)
}

fn best_variant(body: &str) -> Result<Option<&str>> {
    ensure!(
        body.trim_start().lines().next().map(str::trim) == Some("#EXTM3U"),
        "视频地址未返回 HLS 播放列表"
    );
    let mut best = None;
    let mut max = 0;
    let mut iter = body.lines().map(str::trim);
    while let Some(line) = iter.next() {
        if let Some(opts) = line.strip_prefix("#EXT-X-STREAM-INF:") {
            ensure!(!opts.contains("AUDIO="), "分离音轨的 HLS 暂不支持离线保存");
            let bitrate = opts
                .split(',')
                .find_map(|part| part.strip_prefix("BANDWIDTH=")?.parse::<u64>().ok())
                .unwrap_or(0);
            let url = iter
                .find(|s| !s.is_empty() && (!s.starts_with('#') || s.starts_with("#EXT")))
                .filter(|s| !s.starts_with('#'))
                .context("缺少 HLS 子列表")?;
            if best.is_none() || bitrate > max {
                max = bitrate;
                best = Some(url);
            }
        }
    }
    Ok(best)
}

pub struct Plan {
    pub manifest: String,
    pub parts: Vec<(String, Url)>,
}

fn plan(url: &Url, body: &str) -> Result<Plan> {
    let mut ended = false;
    let mut frag = false;
    let mut awaiting_segment = false;
    let mut segments = 0;
    for line in body.lines().map(str::trim).filter(|s| !s.is_empty()) {
        if line.starts_with("#EXT-X-KEY:") || line.starts_with("#EXT-X-SESSION-KEY:") {
            bail!("此流标记为加密内容，仅支持在线播放");
        }
        if line.starts_with("#EXT-X-")
            && (line.contains("BYTERANGE")
                || [
                    "#EXT-X-I-FRAMES-ONLY",
                    "#EXT-X-PART:",
                    "#EXT-X-PRELOAD-HINT:",
                    "#EXT-X-GAP",
                    "#EXT-X-STREAM-INF:",
                    "#EXT-X-SKIP:",
                ]
                .iter()
                .any(|tag| line.starts_with(tag)))
        {
            bail!("暂不支持此类 HLS 分片的离线保存");
        }
        if line.starts_with("#EXT-X-MAP:") {
            ensure!(!ended && URI.is_match(line), "HLS 初始化分片无效");
            frag = true;
        } else if line.starts_with("#EXTINF:") {
            ensure!(!awaiting_segment && !ended, "缺少 HLS 分片地址");
            awaiting_segment = true;
        } else if line == "#EXT-X-ENDLIST" {
            ensure!(!awaiting_segment, "最后一个 HLS 分片缺少地址");
            ended = true;
        } else if !line.starts_with('#') {
            ensure!(awaiting_segment && !ended, "HLS 分片缺少时长信息");
            awaiting_segment = false;
            segments += 1;
        }
    }
    ensure!(ended, "仅支持下载已完结的 HLS 点播视频");
    ensure!(segments > 0, "找不到可下载的分片");
    let mut address_bytes = 0;
    let mut parts = Vec::new();
    let manifest = rewrite(url, body, |url| {
        address_bytes += url.as_str().len();
        ensure!(
            parts.len() < 30000 && address_bytes <= 32 * 1024 * 1024,
            "分片数量或地址总长度超限"
        );
        let name = format!("{:05}.{}", parts.len(), if frag { "mp4" } else { "ts" });
        validate_remote(&url)?;
        parts.push((name.clone(), url));
        Ok(name)
    })?;
    Ok(Plan { manifest, parts })
}

pub async fn download_plan(client: &Client, mut url: Url) -> Result<Plan> {
    for _ in 0..3 {
        let (base, body) = text(client, url).await?;
        ensure!(
            !body.contains("#EXT-X-SESSION-KEY"),
            "此流标记为加密内容，仅支持在线播放"
        );
        if let Some(uri) = best_variant(&body)? {
            url = base.join(uri)?;
        } else {
            return plan(&base, &body);
        }
    }
    bail!("播放列表嵌套层数过多")
}

#[cfg(test)]
mod tests {
    use super::*;
    use kuritv_net::remote;
    #[test]
    fn rejects_incomplete_or_mixed_playlists() {
        let url = remote("https://media.test/v/index.m3u8").unwrap();
        for content in [
            "#EXTM3U\n#EXTINF:5,\na.ts\n#EXTINF:5,\n#EXT-X-ENDLIST",
            "#EXTM3U\n#EXT-X-MAP:URI=\"init.mp4\"\n#EXTINF:5,\n#EXT-X-ENDLIST",
            "#EXTM3U\n#EXTINF:5,\na.ts\n#EXT-X-ENDLIST\nb.ts",
            "#EXTM3U\n#EXTINF:5,\na.ts\n#EXT-X-GAP\n#EXTINF:5,\nb.ts\n#EXT-X-ENDLIST",
            "#EXTM3UX\n#EXTINF:5,\na.ts\n#EXT-X-ENDLIST",
        ] {
            assert!(plan(&url, content).is_err(), "{content}");
        }
        assert!(best_variant(
            "#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=4\n#EXT-X-STREAM-INF:BANDWIDTH=3\nsecond.m3u8"
        )
        .is_err());
    }

    #[test]
    fn rewrite_preserves_comment_and_title_metadata() {
        let base = remote("https://media.test/stream/").unwrap();
        let input = "\u{feff}#EXTM3U\r\n#EXTINF:4,URI=\"episode\"\nsegment.ts\n#EXT-X-ENDLIST";
        let rewritten = rewrite(&base, input, |url| Ok(url.into())).unwrap();
        assert_eq!(rewritten,"#EXTM3U\n#EXTINF:4,URI=\"episode\"\nhttps://media.test/stream/segment.ts\n#EXT-X-ENDLIST\n");
    }

    #[test]
    fn nested_hls_keeps_queries_and_maps() {
        let base = remote("https://video.example.org/hls/movie.m3u8").unwrap();
        let body = "#EXTM3U\n#EXT-X-MAP:URI=\"init.mp4\"\n#EXTINF:5,\n../1.m4s?t=1\n#EXT-X-ENDLIST";
        let p = plan(&base, body).unwrap();
        assert_eq!(p.parts[1].1.as_str(), "https://video.example.org/1.m4s?t=1");
        assert!(p.manifest.contains("URI=\"00000.mp4\""));
        assert_eq!(best_variant("#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=100\nhi.m3u8\n#EXT-X-STREAM-INF:BANDWIDTH=20\nlo.m3u8").unwrap(),Some("hi.m3u8"));
        assert!(plan(&base, &body.replace("#EXT-X-ENDLIST", "")).is_err());
        assert!(plan(&base, &body.replace("#EXT-X-MAP:", "#EXT-X-KEY:")).is_err());
        assert!(plan(&base, &body.replace("init.mp4", "http://127.0.0.1/test")).is_err());
    }
}
