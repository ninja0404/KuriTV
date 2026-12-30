use super::{is_retryable_status, is_throttled_status, parse_retry_after, Downloads, Job};
use anyhow::{bail, ensure, Context, Result};
use futures_util::{stream, StreamExt, TryStreamExt};
use kuritv_net::{complete_content_length, parse_content_range, read_limited, remote};
use reqwest::{
    header::{HeaderMap, *},
    RequestBuilder, Response, StatusCode,
};
use std::{path::Path, time::Instant};
use tokio::{
    fs::{self, OpenOptions},
    io::{AsyncReadExt, AsyncSeekExt, AsyncWriteExt},
    sync::{Notify, OwnedSemaphorePermit},
};
use url::Url;

impl Downloads {
    pub(super) async fn download_file(
        &self,
        job: &mut Job,
        part: &Path,
        pause: &Notify,
    ) -> Result<bool> {
        let mut file = OpenOptions::new()
            .create(true)
            .append(true)
            .read(true)
            .open(part)
            .await?;
        let result = tokio::select! {
            biased;
            _ = pause.notified() => Ok(false),
            result = self.write_file(job, &mut file) => result.map(|_| true)
        };
        // Tokio 文件在写操作返回后仍可能有后台写入。先排空再允许恢复。
        file.flush().await?;
        file.sync_all().await?;
        job.done = file.metadata().await?.len();
        job.bytes_done = job.done;
        job.bytes_total = job.total;
        if !result? {
            return Ok(false);
        }
        ensure!(job.total == Some(job.done), "文件大小不匹配，下载未完成");
        job.bytes_total = Some(job.done);
        file.rewind().await?;
        let mut prefix = [0u8; 64];
        let n = job.done.min(prefix.len() as u64) as usize;
        file.read_exact(&mut prefix[..n]).await?;
        let text = String::from_utf8_lossy(&prefix[..n]);
        let body = text.trim_start_matches('\u{feff}').trim_start();
        ensure!(
            !body.starts_with(['<', '{', '[']) && !body.starts_with("#EXTM3U"),
            "服务器返回网页或清单，请检查片源后从头下载"
        );
        Ok(true)
    }

    async fn send_with_retry(
        &self,
        url: &Url,
        use_block_permit: bool,
        attempt: &mut usize,
        build: impl Fn(RequestBuilder) -> RequestBuilder,
    ) -> Result<(Response, Option<OwnedSemaphorePermit>, OwnedSemaphorePermit)> {
        loop {
            let block_permit = if use_block_permit {
                Some(self.acquire_http_block().await?)
            } else {
                None
            };
            let host_permit = self.acquire_host(url).await?;
            let req = build(
                self.client
                    .get(url.clone())
                    .header(ACCEPT_ENCODING, "identity"),
            );
            match req.send().await {
                Ok(res) if res.status().is_success() => {
                    return Ok((res, block_permit, host_permit))
                }
                Ok(res) => {
                    let status = res.status();
                    let retry_after = parse_retry_after(res.headers());
                    drop(res);
                    drop(host_permit);
                    drop(block_permit);
                    if *attempt < self.retry_delays.len() && is_retryable_status(status) {
                        let delay = retry_after.unwrap_or(self.retry_delays[*attempt]);
                        if is_throttled_status(status) {
                            self.penalize_host(url, delay);
                        }
                        *attempt += 1;
                        tokio::time::sleep(delay).await;
                        continue;
                    }
                    bail!("片源返回 HTTP {}", status.as_u16());
                }
                Err(err) => {
                    drop(host_permit);
                    drop(block_permit);
                    if *attempt < self.retry_delays.len() && !err.is_redirect() && !err.is_builder()
                    {
                        let delay = self.retry_delays[*attempt];
                        *attempt += 1;
                        tokio::time::sleep(delay).await;
                        continue;
                    }
                    return Err(err.into());
                }
            }
        }
    }

    async fn write_file(&self, job: &mut Job, file: &mut fs::File) -> Result<()> {
        let offset = file.metadata().await?.len();
        ensure!(
            job.total.is_none_or(|n| offset <= n),
            "本地临时文件过大，请从头下载"
        );
        if offset > 0 && job.total == Some(offset) {
            job.done = offset;
            job.bytes_done = offset;
            job.bytes_total = job.total;
            return Ok(());
        }
        let url = remote(&job.url)?;
        let resume_tag = if offset > 0 {
            Some(
                job.validator
                    .as_ref()
                    .context("服务器未提供校验标识，无法安全续传，请从头下载")?
                    .as_str(),
            )
        } else {
            None
        };
        let mut attempt = 0;
        let (mut res, _, initial_permit) = self
            .send_with_retry(&url, false, &mut attempt, |req| {
                if let Some(tag) = resume_tag {
                    req.header(RANGE, format!("bytes={offset}-"))
                        .header(IF_RANGE, tag)
                } else {
                    req
                }
            })
            .await?;
        let headers = res.headers();
        let mime = headers
            .get(CONTENT_TYPE)
            .and_then(|s| s.to_str().ok())
            .unwrap_or("");
        ensure!(
            mime.starts_with("video/")
                || mime.contains("octet-stream")
                || mime == "application/mp4",
            "下载地址没有返回视频"
        );
        let tag = [ETAG, LAST_MODIFIED]
            .iter()
            .filter_map(|h| headers.get(h)?.to_str().ok())
            .find(|s| !s.starts_with("W/"))
            .map(str::to_owned);
        let ranges = headers.get(ACCEPT_RANGES).is_some_and(|v| v == "bytes")
            && headers
                .get(ETAG)
                .is_some_and(|t| t.as_bytes().starts_with(b"\""));
        let total = if offset > 0 {
            ensure!(
                res.status() == StatusCode::PARTIAL_CONTENT && job.validator == tag,
                "文件已经改变或服务器不支持续传，请从头下载"
            );
            let range = headers
                .get(CONTENT_RANGE)
                .and_then(|s| s.to_str().ok())
                .context("服务器未返回分段信息")?;
            let total = check_range(range, offset, res.content_length())?;
            ensure!(
                job.total.is_none_or(|n| n == total),
                "文件大小已改变，已停止续传"
            );
            Some(total)
        } else {
            complete_length(res.status(), headers, res.content_length())?
        };
        job.validator = tag;
        job.total = total;
        job.done = offset;
        job.bytes_done = offset;
        job.bytes_total = total;
        self.save(job, true)?;
        const BLOCK: u64 = 4 * 1024 * 1024;
        let mut tick = Instant::now();
        while let Some(chunk) = res.chunk().await? {
            file.write_all(&chunk).await?;
            job.done += chunk.len() as u64;
            job.bytes_done = job.done;
            if let Some(total) = total
                .filter(|t| ranges && *t - offset >= 4 * BLOCK && job.done - offset >= 1024 * 1024)
            {
                drop(res);
                drop(initial_permit);
                let url = remote(&job.url)?;
                let validator = job.validator.clone().context("缺少分段校验信息")?;
                let tasks = stream::iter((job.done..total).step_by(BLOCK as usize))
                    .map(|first| {
                        self.block(
                            url.clone(),
                            validator.clone(),
                            first,
                            first.saturating_add(BLOCK - 1).min(total - 1),
                            total,
                        )
                    })
                    .buffered(4);
                tokio::pin!(tasks);
                while let Some(chunk) = tasks.try_next().await? {
                    file.write_all(&chunk).await?;
                    job.done += chunk.len() as u64;
                    job.bytes_done = job.done;
                    self.save(job, false)?;
                }
                break;
            }
            if tick.elapsed().as_millis() >= 300 {
                self.save(job, false)?;
                tick = Instant::now();
            }
        }
        ensure!(
            job.done > 0 && total.is_none_or(|n| job.done == n),
            "文件大小不匹配，下载未完成"
        );
        job.total = Some(job.done);
        job.bytes_done = job.done;
        job.bytes_total = Some(job.done);
        Ok(())
    }

    async fn block(
        &self,
        url: Url,
        tag: String,
        first: u64,
        last: u64,
        total: u64,
    ) -> Result<Vec<u8>> {
        let mut attempt = 0;
        loop {
            let (res, block_permit, host_permit) = self
                .send_with_retry(&url, true, &mut attempt, |req| {
                    req.header(RANGE, format!("bytes={first}-{last}"))
                        .header(IF_RANGE, &tag)
                })
                .await?;
            let expected = format!("bytes {first}-{last}/{total}");
            ensure!(
                res.status() == StatusCode::PARTIAL_CONTENT
                    && res
                        .headers()
                        .get(CONTENT_RANGE)
                        .is_some_and(|h| h == expected.as_str())
                    && res.headers().get(ETAG).is_some_and(|h| h == tag.as_str()),
                "分段范围或文件标识已变更，已停止写入"
            );
            let size = (last - first + 1) as usize;
            match read_limited(res, size).await {
                Ok(bytes) if bytes.len() == size => return Ok(bytes),
                Ok(_) if attempt < self.retry_delays.len() => {
                    drop(host_permit);
                    drop(block_permit);
                    let delay = self.retry_delays[attempt];
                    attempt += 1;
                    tokio::time::sleep(delay).await;
                }
                Ok(_) => bail!("分段内容缺失"),
                Err(_) if attempt < self.retry_delays.len() => {
                    drop(host_permit);
                    drop(block_permit);
                    let delay = self.retry_delays[attempt];
                    attempt += 1;
                    tokio::time::sleep(delay).await;
                }
                Err(err) => return Err(err),
            }
        }
    }
}

pub(super) fn complete_length(
    status: StatusCode,
    headers: &HeaderMap,
    size: Option<u64>,
) -> Result<Option<u64>> {
    complete_content_length(status, headers, size).context("下载响应不完整")
}

pub(super) fn check_range(header: &str, start: u64, size: Option<u64>) -> Result<u64> {
    let range = parse_content_range(header, size)?;
    ensure!(
        range.start == start && range.end == range.total - 1,
        "服务器返回的续传范围不匹配"
    );
    Ok(range.total)
}
