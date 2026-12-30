use super::{
    is_retryable_status, is_throttled_status, parse_retry_after, Downloads, Job, MAX_RETRY_AFTER,
};
use anyhow::{anyhow, ensure, Context, Result};
use futures_util::{stream, StreamExt, TryStreamExt};
use kuritv_media::hls::{download_plan, Plan};
use kuritv_net::{parse_content_range, remote};
use reqwest::{
    header::{HeaderMap, ACCEPT_ENCODING, CONTENT_RANGE, ETAG, IF_RANGE, RANGE},
    Response, StatusCode,
};
use std::{
    io::Read,
    path::{Path, PathBuf},
    sync::{
        atomic::{AtomicU64, Ordering},
        Arc, Mutex,
    },
    time::{Duration, Instant},
};
use tokio::{
    fs::{self, OpenOptions},
    io::AsyncWriteExt,
};
use url::Url;

const MAX_SEGMENT_BYTES: u64 = 128 * 1024 * 1024;
const MAX_SLICE_REQUESTS: usize = 32;
const BYTES_FLUSH_INTERVAL: Duration = Duration::from_millis(200);

struct LiveBytes<'a> {
    downloads: &'a Downloads,
    job_id: String,
    total: Arc<AtomicU64>,
    last_flush: Mutex<Option<Instant>>,
}

impl<'a> LiveBytes<'a> {
    fn new(downloads: &'a Downloads, job_id: String, initial: u64) -> Self {
        Self {
            downloads,
            job_id,
            total: Arc::new(AtomicU64::new(initial)),
            last_flush: Mutex::new(None),
        }
    }

    fn flush(&self, force: bool) {
        if !force {
            let mut last = self.last_flush.lock().unwrap();
            let now = Instant::now();
            if last.is_some_and(|t| now.duration_since(t) < BYTES_FLUSH_INTERVAL) {
                return;
            }
            *last = Some(now);
        } else {
            *self.last_flush.lock().unwrap() = Some(Instant::now());
        }
        self.downloads.sync_live_bytes(&self.job_id, &self.total);
    }

    fn sync_completed(&self, done: u64) {
        *self.last_flush.lock().unwrap() = Some(Instant::now());
        self.downloads
            .sync_hls_progress(&self.job_id, done, &self.total);
    }

    fn begin_attempt(&self) -> AttemptBytesGuard<'_> {
        AttemptBytesGuard {
            live: self,
            added: 0,
            committed: false,
        }
    }
}

struct AttemptBytesGuard<'a> {
    live: &'a LiveBytes<'a>,
    added: u64,
    committed: bool,
}

impl AttemptBytesGuard<'_> {
    fn add(&mut self, delta: u64) {
        if delta == 0 {
            return;
        }
        self.added += delta;
        self.live.total.fetch_add(delta, Ordering::SeqCst);
        self.live.flush(false);
    }

    fn commit(mut self) -> u64 {
        self.committed = true;
        self.added
    }
}

impl Drop for AttemptBytesGuard<'_> {
    fn drop(&mut self) {
        if !self.committed && self.added > 0 {
            self.live.total.fetch_sub(self.added, Ordering::SeqCst);
            self.live.flush(true);
        }
    }
}

enum SegmentError {
    Retryable {
        error: anyhow::Error,
        retry_after: Option<Duration>,
        throttle: bool,
    },
    Fatal(anyhow::Error),
}

struct TempFileGuard(Option<PathBuf>);

impl TempFileGuard {
    fn new(path: PathBuf) -> Self {
        Self(Some(path))
    }

    fn persist(mut self, dest: &Path) -> Result<()> {
        let src = self.0.take().unwrap();
        if let Err(err) = std::fs::rename(&src, dest) {
            let _ = std::fs::remove_file(&src);
            return Err(err.into());
        }
        Ok(())
    }
}

impl Drop for TempFileGuard {
    fn drop(&mut self) {
        if let Some(path) = self.0.take() {
            let _ = std::fs::remove_file(path);
        }
    }
}

impl Downloads {
    pub(super) async fn download_hls(&self, job: &mut Job, path: &Path) -> Result<()> {
        let plan = self.fetch_plan(remote(&job.url)?).await?;
        fs::create_dir_all(path).await?;
        let identity = path.join(".sources");
        let urls = plan
            .parts
            .iter()
            .map(|(_, s)| s.as_str())
            .collect::<Vec<_>>()
            .join("\n");
        if identity.try_exists()? {
            ensure!(!identity.is_symlink(), "播放清单路径无效");
            let previous = fs::read_to_string(&identity).await?;
            let (sources, manifest) = previous
                .split_once("\n\n")
                .context("下载清单无效，请从头下载")?;
            ensure!(
                sources == urls && manifest == plan.manifest,
                "播放清单已变更，请从头下载"
            );
        } else {
            let mut files = fs::read_dir(path).await?;
            while let Some(entry) = files.next_entry().await? {
                ensure!(
                    entry.file_name() == ".sources.tmp",
                    "下载清单丢失，请从头下载"
                );
            }
            write_meta(&identity, &format!("{urls}\n\n{}", plan.manifest)).await?;
        }
        let total = plan.parts.len() as u64;
        let base_dir = path.to_path_buf();
        let parts = plan.parts;
        let (completed, mut completed_bytes, missing) =
            tokio::task::spawn_blocking(move || inspect_existing_segments(&base_dir, parts))
                .await??;
        job.total = Some(total);
        job.done = completed;
        job.bytes_done = completed_bytes;
        job.bytes_total = None;
        self.save(job, true)?;
        let live = LiveBytes::new(self, job.id.clone(), completed_bytes);
        let live_ref = &live;
        let tasks = stream::iter(missing)
            .map(|(seg_path, url, mp4)| self.segment(seg_path, url, mp4, live_ref))
            .buffer_unordered(4);
        tokio::pin!(tasks);
        while let Some(seg_bytes) = tasks.try_next().await? {
            job.done += 1;
            completed_bytes += seg_bytes;
            job.bytes_done = completed_bytes;
            live.sync_completed(job.done);
        }
        job.bytes_done = completed_bytes;
        job.bytes_total = Some(completed_bytes);
        self.save(job, false)?;
        cleanup_stale_temps(path).await;
        write_meta(&path.join("index.m3u8"), &plan.manifest).await?;
        std::fs::remove_file(identity)?;
        Ok(())
    }

    async fn fetch_plan(&self, url: Url) -> Result<Plan> {
        let mut attempt = 0;
        loop {
            let outcome = {
                let _permit = self.acquire_host(&url).await?;
                download_plan(&self.client, url.clone()).await
            };
            match outcome {
                Ok(plan) => return Ok(plan),
                Err(error) => {
                    if attempt < self.retry_delays.len() && is_retryable_plan_error(&error) {
                        let delay = self.retry_delays[attempt];
                        if is_throttled_plan_error(&error) {
                            self.penalize_host(&url, delay);
                        }
                        attempt += 1;
                        tokio::time::sleep(delay).await;
                        continue;
                    }
                    return Err(error);
                }
            }
        }
    }

    async fn segment(
        &self,
        path: PathBuf,
        url: Url,
        mp4: bool,
        live: &LiveBytes<'_>,
    ) -> Result<u64> {
        let mut attempt = 0;
        loop {
            let outcome = {
                let _permit = self.acquire_host(&url).await?;
                self.download_segment_once(&path, &url, mp4, live).await
            };
            match outcome {
                Ok(written) => return Ok(written),
                Err(SegmentError::Fatal(err)) => return Err(err),
                Err(SegmentError::Retryable {
                    error,
                    retry_after,
                    throttle,
                }) => {
                    if attempt >= self.retry_delays.len() {
                        return Err(error);
                    }
                    let delay = retry_after
                        .unwrap_or(self.retry_delays[attempt])
                        .min(MAX_RETRY_AFTER);
                    if throttle {
                        self.penalize_host(&url, delay);
                    }
                    attempt += 1;
                    tokio::time::sleep(delay).await;
                }
            }
        }
    }

    async fn download_segment_once(
        &self,
        path: &Path,
        url: &Url,
        mp4: bool,
        live: &LiveBytes<'_>,
    ) -> std::result::Result<u64, SegmentError> {
        let res = self
            .client
            .get(url.clone())
            .header(ACCEPT_ENCODING, "identity")
            .send()
            .await
            .map_err(classify_reqwest_error)?;
        let status = res.status();
        if let Some(err) = check_http_status(status, res.headers()) {
            return Err(err);
        }

        let tmp = path.with_extension("tmp");
        let guard = TempFileGuard::new(tmp.clone());
        let mut bytes_guard = live.begin_attempt();
        let mut file = new_tmp(&tmp).await.map_err(SegmentError::Fatal)?;
        let mut prefix = Vec::with_capacity(8);
        let mut total_written = 0u64;

        match status {
            StatusCode::OK => {
                let expected = res.content_length();
                if expected.is_some_and(|n| n > MAX_SEGMENT_BYTES) {
                    return Err(SegmentError::Fatal(anyhow!("HLS 分片超过大小限制")));
                }
                let n = stream_body(res, &mut file, &mut prefix, 0, &mut bytes_guard).await?;
                total_written += n;
                if expected.is_some_and(|want| total_written != want) {
                    return Err(SegmentError::Retryable {
                        error: anyhow!("分片响应不完整"),
                        retry_after: None,
                        throttle: false,
                    });
                }
            }
            StatusCode::PARTIAL_CONTENT => {
                let etag = strong_etag(res.headers());
                let (expected_total, written) =
                    read_partial_slice(res, 0, None, &mut file, &mut prefix, &mut bytes_guard)
                        .await?;
                total_written += written;

                let mut requests = 0usize;
                while total_written < expected_total {
                    requests += 1;
                    if requests > MAX_SLICE_REQUESTS {
                        return Err(SegmentError::Fatal(anyhow!("分片响应不完整")));
                    }
                    let mut req = self
                        .client
                        .get(url.clone())
                        .header(ACCEPT_ENCODING, "identity")
                        .header(RANGE, format!("bytes={total_written}-"));
                    if let Some(tag) = &etag {
                        req = req.header(IF_RANGE, tag);
                    }
                    let next = req.send().await.map_err(classify_reqwest_error)?;
                    let next_status = next.status();
                    if let Some(err) = check_http_status(next_status, next.headers()) {
                        return Err(err);
                    }
                    if next_status != StatusCode::PARTIAL_CONTENT {
                        return Err(SegmentError::Fatal(anyhow!("分片响应不完整")));
                    }
                    if let Some(expected_tag) = &etag {
                        if let Some(got_tag) = strong_etag(next.headers()) {
                            if got_tag != *expected_tag {
                                return Err(SegmentError::Fatal(anyhow!("分片内容已变更")));
                            }
                        }
                    }
                    let (_, part_written) = read_partial_slice(
                        next,
                        total_written,
                        Some(expected_total),
                        &mut file,
                        &mut prefix,
                        &mut bytes_guard,
                    )
                    .await?;
                    total_written += part_written;
                }
                if total_written != expected_total {
                    return Err(SegmentError::Fatal(anyhow!("分片响应不完整")));
                }
            }
            other => {
                return Err(SegmentError::Fatal(anyhow!(
                    "分片响应状态异常（HTTP {}）",
                    other.as_u16()
                )));
            }
        }

        file.flush()
            .await
            .map_err(|e| SegmentError::Fatal(e.into()))?;
        drop(file);
        if !valid_segment(&prefix, mp4, total_written) {
            return Err(SegmentError::Fatal(anyhow!("收到无效的 HLS 分片")));
        }
        guard.persist(path).map_err(SegmentError::Fatal)?;
        Ok(bytes_guard.commit())
    }
}

async fn read_partial_slice(
    res: Response,
    expected_start: u64,
    expected_total: Option<u64>,
    file: &mut fs::File,
    prefix: &mut Vec<u8>,
    bytes: &mut AttemptBytesGuard<'_>,
) -> std::result::Result<(u64, u64), SegmentError> {
    let range_header = res
        .headers()
        .get(CONTENT_RANGE)
        .and_then(|s| s.to_str().ok())
        .ok_or_else(|| SegmentError::Fatal(anyhow!("分片响应不完整")))?;
    let range = parse_content_range(range_header, res.content_length())
        .map_err(|_| SegmentError::Fatal(anyhow!("分片响应不完整")))?;
    if range.start != expected_start || expected_total.is_some_and(|t| range.total != t) {
        return Err(SegmentError::Fatal(anyhow!("分片响应不完整")));
    }
    if range.total > MAX_SEGMENT_BYTES {
        return Err(SegmentError::Fatal(anyhow!("HLS 分片超过大小限制")));
    }
    let slice_expected = range.end - range.start + 1;
    let written = stream_body(res, file, prefix, expected_start, bytes).await?;
    if written != slice_expected {
        return Err(SegmentError::Retryable {
            error: anyhow!("分片响应不完整"),
            retry_after: None,
            throttle: false,
        });
    }
    Ok((range.total, written))
}

async fn stream_body(
    mut res: Response,
    file: &mut fs::File,
    prefix: &mut Vec<u8>,
    already_written: u64,
    bytes: &mut AttemptBytesGuard<'_>,
) -> std::result::Result<u64, SegmentError> {
    let mut written = 0u64;
    while let Some(chunk) = res.chunk().await.map_err(classify_reqwest_error)? {
        let len = chunk.len() as u64;
        if already_written + written + len > MAX_SEGMENT_BYTES {
            return Err(SegmentError::Fatal(anyhow!("HLS 分片超过大小限制")));
        }
        if prefix.len() < 8 {
            let need = (8 - prefix.len()).min(chunk.len());
            prefix.extend_from_slice(&chunk[..need]);
        }
        file.write_all(&chunk)
            .await
            .map_err(|e| SegmentError::Fatal(e.into()))?;
        written += len;
        bytes.add(len);
    }
    Ok(written)
}

type ExistingSegments = (u64, u64, Vec<(PathBuf, Url, bool)>);

fn inspect_existing_segments(dir: &Path, parts: Vec<(String, Url)>) -> Result<ExistingSegments> {
    let mut completed = 0u64;
    let mut completed_bytes = 0u64;
    let mut missing = Vec::with_capacity(parts.len());
    for (name, url) in parts {
        let seg_path = dir.join(name);
        let mp4 = seg_path.extension().is_some_and(|ext| ext == "mp4");
        match std::fs::symlink_metadata(&seg_path) {
            Ok(meta) => {
                ensure!(!meta.file_type().is_symlink(), "分片路径无效");
                completed_bytes += verify_existing_segment_with_meta(&seg_path, &meta, mp4)?;
                completed += 1;
            }
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => {
                missing.push((seg_path, url, mp4));
            }
            Err(err) => return Err(err.into()),
        }
    }
    Ok((completed, completed_bytes, missing))
}

fn verify_existing_segment_with_meta(
    path: &Path,
    meta: &std::fs::Metadata,
    mp4: bool,
) -> Result<u64> {
    let size = meta.len();
    ensure!(
        meta.is_file() && (8..=MAX_SEGMENT_BYTES).contains(&size),
        "已有分片不完整，请从头下载"
    );
    let mut prefix = [0; 8];
    std::fs::File::open(path)?.read_exact(&mut prefix)?;
    ensure!(
        valid_segment(&prefix, mp4, size),
        "已有分片不完整，请从头下载"
    );
    Ok(size)
}

fn verify_existing_segment(path: &Path, mp4: bool) -> Result<u64> {
    let meta = std::fs::symlink_metadata(path)?;
    verify_existing_segment_with_meta(path, &meta, mp4)
}

fn matches_part_name(name: &str, index: usize, ext: &str) -> bool {
    let Some((num, suffix)) = name.split_once('.') else {
        return false;
    };
    suffix == ext
        && num.len() == 5
        && num.bytes().all(|b| b.is_ascii_digit())
        && num.parse::<usize>().ok() == Some(index)
}

fn local_parts(manifest: &str) -> Option<Vec<&str>> {
    let mut lines = manifest
        .lines()
        .map(str::trim)
        .filter(|line| !line.is_empty());
    if lines.next()? != "#EXTM3U" {
        return None;
    }
    let mut parts = Vec::new();
    let mut fragmented = false;
    let mut pending = false;
    let mut ended = false;
    let mut media = false;
    for line in lines {
        let name = if let Some(attrs) = line.strip_prefix("#EXT-X-MAP:") {
            fragmented = true;
            attrs
                .split(',')
                .find_map(|attr| attr.trim().strip_prefix("URI=\"")?.strip_suffix('"'))?
        } else if line.starts_with("#EXTINF:") {
            if pending || ended {
                return None;
            }
            pending = true;
            continue;
        } else if line == "#EXT-X-ENDLIST" {
            if pending || ended {
                return None;
            }
            ended = true;
            continue;
        } else if line.starts_with('#') {
            if line.starts_with("#EXT-X-") && line.contains("URI=") {
                return None;
            }
            continue;
        } else {
            if !pending {
                return None;
            }
            pending = false;
            media = true;
            line
        };
        let ext = if fragmented { "mp4" } else { "ts" };
        if ended || parts.len() >= 30000 || !matches_part_name(name, parts.len(), ext) {
            return None;
        }
        parts.push(name);
    }
    (ended && media).then_some(parts)
}

pub(super) fn recovered_stats(dir: &Path, expected: u64, complete: bool) -> Option<(u64, u64)> {
    if !std::fs::symlink_metadata(dir).ok()?.is_dir() {
        return None;
    }
    let index = dir.join(if complete { "index.m3u8" } else { ".sources" });
    let meta = std::fs::symlink_metadata(&index).ok()?;
    let max_mib = if complete { 16 } else { 49 };
    if !meta.is_file() || meta.len() > max_mib * 1024 * 1024 {
        return None;
    }
    let text = std::fs::read_to_string(index).ok()?;
    let manifest = if complete {
        &text
    } else {
        let (sources, manifest) = text.split_once("\n\n")?;
        if sources.lines().count() as u64 != expected {
            return None;
        }
        manifest
    };
    let parts = local_parts(manifest)?;
    if parts.len() as u64 != expected {
        return None;
    }
    let mut count = 0;
    let mut bytes = 0;
    for name in parts {
        if let Ok(size) = verify_existing_segment(&dir.join(name), name.ends_with(".mp4")) {
            count += 1;
            bytes += size;
        }
    }
    Some((count, bytes))
}

async fn cleanup_stale_temps(dir: &Path) {
    let Ok(mut entries) = fs::read_dir(dir).await else {
        return;
    };
    while let Ok(Some(entry)) = entries.next_entry().await {
        let path = entry.path();
        if path.extension().is_some_and(|ext| ext == "tmp") {
            let _ = fs::remove_file(path).await;
        }
    }
}

fn check_http_status(status: StatusCode, headers: &HeaderMap) -> Option<SegmentError> {
    if status.is_success() {
        return None;
    }
    let error = anyhow!("片源返回 HTTP {}", status.as_u16());
    if is_retryable_status(status) {
        Some(SegmentError::Retryable {
            error,
            retry_after: parse_retry_after(headers),
            throttle: is_throttled_status(status),
        })
    } else {
        Some(SegmentError::Fatal(error))
    }
}

fn is_throttled_plan_error(error: &anyhow::Error) -> bool {
    error
        .downcast_ref::<reqwest::Error>()
        .and_then(|req| req.status())
        .is_some_and(is_throttled_status)
}

fn is_retryable_plan_error(error: &anyhow::Error) -> bool {
    let Some(req) = error.downcast_ref::<reqwest::Error>() else {
        return false;
    };
    if let Some(status) = req.status() {
        return is_retryable_status(status);
    }
    req.is_timeout() || req.is_connect() || req.is_body() || req.is_request()
}

fn classify_reqwest_error(error: reqwest::Error) -> SegmentError {
    if error.is_redirect() || error.is_builder() {
        return SegmentError::Fatal(error.into());
    }
    if let Some(status) = error.status() {
        if !is_retryable_status(status) {
            return SegmentError::Fatal(error.into());
        }
        return SegmentError::Retryable {
            error: error.into(),
            retry_after: None,
            throttle: is_throttled_status(status),
        };
    }
    SegmentError::Retryable {
        error: error.into(),
        retry_after: None,
        throttle: false,
    }
}

fn strong_etag(headers: &HeaderMap) -> Option<String> {
    headers
        .get(ETAG)?
        .to_str()
        .ok()
        .filter(|s| !s.starts_with("W/"))
        .map(str::to_owned)
}

async fn new_tmp(path: &Path) -> Result<fs::File> {
    if path.try_exists()? {
        fs::remove_file(path).await?;
    }
    Ok(OpenOptions::new()
        .create_new(true)
        .write(true)
        .open(path)
        .await?)
}

async fn write_meta(path: &Path, content: &str) -> Result<()> {
    let tmp = path.with_file_name(format!(
        "{}.tmp",
        path.file_name().unwrap().to_string_lossy()
    ));
    let guard = TempFileGuard::new(tmp.clone());
    let mut file = new_tmp(&tmp).await?;
    file.write_all(content.as_bytes()).await?;
    file.flush().await?;
    drop(file);
    guard.persist(path)?;
    Ok(())
}

pub(super) fn valid_segment(data: &[u8], mp4: bool, size: u64) -> bool {
    if mp4 {
        matches!(
            data.get(4..8),
            Some(b"ftyp" | b"styp" | b"moof" | b"sidx" | b"emsg")
        ) && u32::from_be_bytes(data[..4].try_into().unwrap()) as u64 <= size
    } else {
        (size >= 188 && size.is_multiple_of(188) && data.first() == Some(&0x47))
            || (size >= 10 && data.starts_with(b"ID3"))
    }
}
