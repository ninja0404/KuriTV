use anyhow::{ensure, Context, Result};
use axum::{
    body::{Body, Bytes},
    http::{header::*, HeaderMap, HeaderValue, StatusCode},
    response::Response,
};
use futures_util::{stream, StreamExt, TryStreamExt};
use kuritv_net::parse_content_range;
use reqwest::Client;
use std::{
    sync::{Arc, Mutex},
    time::{Duration, Instant},
};

// WebKit probes 0-1, 0-1445 and 0-1 again before requesting the full MP4.
const PREFIX_SIZE: usize = 1024 * 1024;
const PREFIX_LIMIT: usize = 8 * 1024 * 1024;
const PREFIX_BLOCK: usize = 64 * 1024;
const PREFETCH_BUDGET: Duration = Duration::from_millis(1250);
const PREFETCH_STALL: Duration = Duration::from_millis(450);
const PREFIX_TTL: Duration = Duration::from_secs(60);

#[derive(Clone, Default)]
pub(super) struct PrefixCache {
    slot: Arc<Mutex<Option<Prefix>>>,
}

pub(super) fn probe_range(headers: &HeaderMap) -> Option<String> {
    (headers.get(RANGE).is_some_and(|h| h == "bytes=0-1") && !headers.contains_key(IF_RANGE))
        .then(|| format!("bytes=0-{}", PREFIX_SIZE - 1))
}

impl PrefixCache {
    pub(super) fn serve(
        &self,
        client: &Client,
        url: &url::Url,
        headers: &HeaderMap,
    ) -> Option<Result<Response>> {
        let mut slot = self.slot.lock().unwrap();
        slot.take_if(|p| {
            Instant::now() >= p.expires
                || (p.url == *url && headers.get(IF_RANGE).is_some_and(|tag| tag != p.tag))
        });
        let prefix = slot.as_ref()?;
        let (first, last) = prefix.range(url, headers)?;
        Some(prefix.serve(client, self, first, last))
    }

    pub(super) fn revalidate(&self, url: &url::Url, res: &reqwest::Response) {
        self.slot.lock().unwrap().take_if(|p| {
            p.url == *url && (!res.status().is_success() || !p.refresh_policy(res.headers()))
        });
    }

    pub(super) async fn probe(
        &self,
        url: url::Url,
        mut res: reqwest::Response,
    ) -> Result<Response> {
        let h = res.headers();
        let header = h
            .get(CONTENT_RANGE)
            .and_then(|v| v.to_str().ok())
            .context("片源探测范围无效")?;
        let range =
            parse_content_range(header, res.content_length()).context("片源探测长度无效")?;
        let (end, total) = (range.end, range.total);
        ensure!(
            range.start == 0 && end < PREFIX_SIZE as u64 && (end >= 1 || total == 1),
            "片源探测长度无效"
        );
        let mut builder = partial(0, 1.min(end), total);
        if let Some(tag) = h.get(ETAG) {
            builder = builder.header(ETAG, tag);
        }
        let created = Instant::now();
        let tag = cacheable_tag(h);
        let wanted = end as usize + 1;
        let mut data = Vec::with_capacity(if tag.is_some() { wanted } else { 2 });
        while data.len() < wanted.min(2) {
            let chunk = res.chunk().await?.context("片源探测内容不完整")?;
            ensure!(data.len() + chunk.len() <= wanted, "片源探测长度无效");
            data.extend_from_slice(&chunk);
        }
        let Some((tag, ttl)) = tag else {
            data.truncate(2);
            return Ok(builder.body(Body::from(data))?);
        };
        let until = tokio::time::Instant::now() + PREFETCH_BUDGET;
        while data.len() < wanted && tokio::time::Instant::now() < until {
            let Ok(next) = tokio::time::timeout_at(
                until.min(tokio::time::Instant::now() + PREFETCH_STALL),
                res.chunk(),
            )
            .await
            else {
                break;
            };
            let chunk = next?.context("片源探测内容不完整")?;
            ensure!(data.len() + chunk.len() <= wanted, "片源探测长度无效");
            data.extend_from_slice(&chunk);
        }
        let data = Bytes::from(data.into_boxed_slice());
        let body = Body::from(data.slice(..data.len().min(2)));
        *self.slot.lock().unwrap() = Some(Prefix {
            url,
            data: PrefixData::new(data),
            total,
            tag,
            created,
            expires: created + ttl,
        });
        Ok(builder.body(body)?)
    }
}

struct Prefix {
    url: url::Url,
    data: PrefixData,
    total: u64,
    tag: HeaderValue,
    created: Instant,
    expires: Instant,
}

struct PrefixData {
    blocks: Vec<Bytes>,
    pending: Vec<u8>,
    len: usize,
}

impl PrefixData {
    fn new(probe: Bytes) -> Self {
        Self {
            len: probe.len(),
            blocks: vec![probe],
            pending: Vec::new(),
        }
    }

    // Overlapping WebKit requests may deliver the same bytes in different chunk sizes.
    fn append(&mut self, offset: usize, chunk: &[u8]) {
        let Some(skip) = self.len.checked_sub(offset) else {
            return;
        };
        if skip >= chunk.len() {
            return;
        }
        let mut bytes = &chunk[skip..];
        while !bytes.is_empty() && self.len < PREFIX_LIMIT {
            if self.pending.is_empty() {
                self.pending = Vec::with_capacity(PREFIX_BLOCK.min(PREFIX_LIMIT - self.len));
            }
            let count = bytes
                .len()
                .min(PREFIX_LIMIT - self.len)
                .min(self.pending.capacity() - self.pending.len());
            self.pending.extend_from_slice(&bytes[..count]);
            self.len += count;
            bytes = &bytes[count..];
            if self.pending.len() == self.pending.capacity() {
                self.blocks.push(std::mem::take(&mut self.pending).into());
            }
        }
    }

    fn slices(&self, first: usize, end: usize) -> Vec<Bytes> {
        let mut parts = Vec::new();
        let mut offset = 0;
        for block in &self.blocks {
            if first < offset + block.len() {
                parts.push(
                    block.slice(first.saturating_sub(offset)..(end - offset).min(block.len())),
                );
            }
            offset += block.len();
            if offset >= end {
                return parts;
            }
        }
        parts.push(Bytes::copy_from_slice(
            &self.pending[first.saturating_sub(offset)..end - offset],
        ));
        parts
    }
}

impl Prefix {
    fn range(&self, url: &url::Url, headers: &HeaderMap) -> Option<(u64, u64)> {
        if self.url != *url
            || Instant::now() >= self.expires
            || headers.get(IF_RANGE).is_some_and(|v| v != self.tag)
        {
            return None;
        }
        let (a, b) = headers
            .get(RANGE)?
            .to_str()
            .ok()?
            .strip_prefix("bytes=")?
            .split_once('-')?;
        if !a.bytes().chain(b.bytes()).all(|c| c.is_ascii_digit())
            || headers.get_all(RANGE).iter().count() != 1
        {
            return None;
        }
        let first = a.parse::<u64>().ok()?;
        let last = if b.is_empty() {
            self.total - 1
        } else {
            b.parse::<u64>().ok()?.min(self.total - 1)
        };
        (first <= last && first < self.data.len as u64).then_some((first, last))
    }

    fn serve(
        &self,
        client: &Client,
        cache: &PrefixCache,
        first: u64,
        last: u64,
    ) -> Result<Response> {
        let boundary = self.data.len as u64;
        let mut parts = self
            .data
            .slices(first as usize, (last + 1).min(boundary) as usize);
        let builder = partial(first, last, self.total).header(ETAG, &self.tag);
        if last < boundary && parts.len() == 1 {
            return Ok(builder.body(Body::from(parts.pop().unwrap()))?);
        }
        // A seek may cancel this response before the client consumes the prefix.
        let start = stream::iter(parts).map(Ok::<_, anyhow::Error>);
        if last < boundary {
            return Ok(builder.body(Body::from_stream(start))?);
        }
        let (url, total, tag, created) =
            (self.url.clone(), self.total, self.tag.clone(), self.created);
        let client = client.clone();
        let cache = cache.clone();
        let tail = stream::once(async move {
            let res = client
                .get(url.clone())
                .header(ACCEPT_ENCODING, "identity")
                .header(RANGE, format!("bytes={boundary}-{last}"))
                .header(IF_RANGE, &tag)
                .send()
                .await?;
            let expected = format!("bytes {boundary}-{last}/{total}");
            let valid = res.status() == StatusCode::PARTIAL_CONTENT
                && res.headers().get(ETAG) == Some(&tag)
                && res
                    .headers()
                    .get(CONTENT_RANGE)
                    .is_some_and(|h| h == expected.as_str())
                && res
                    .content_length()
                    .is_none_or(|n| n == last - boundary + 1);
            let mut capture = false;
            {
                let mut slot = cache.slot.lock().unwrap();
                if let Some(p) = slot
                    .as_mut()
                    .filter(|p| p.created == created && p.url == url)
                {
                    if valid && p.refresh_policy(res.headers()) {
                        capture = p.data.len < PREFIX_LIMIT;
                    } else {
                        *slot = None;
                    }
                }
            }
            if !valid {
                anyhow::bail!("片源或分段发生变化，请重新载入");
            }
            let mut offset = boundary;
            Ok::<_, anyhow::Error>(res.bytes_stream().map_err(anyhow::Error::from).map_ok(
                move |chunk| {
                    if capture {
                        let mut slot = cache.slot.lock().unwrap();
                        capture = slot.as_mut().is_some_and(|p| {
                            if p.created != created || p.url != url || Instant::now() >= p.expires {
                                return false;
                            }
                            let count = (chunk.len() as u64).min(last + 1 - offset) as usize;
                            p.data.append(offset as usize, &chunk[..count]);
                            offset += count as u64;
                            p.data.len < PREFIX_LIMIT && offset <= last
                        });
                    }
                    chunk
                },
            ))
        })
        .try_flatten();
        Ok(builder.body(Body::from_stream(start.chain(tail)))?)
    }

    fn refresh_policy(&mut self, headers: &HeaderMap) -> bool {
        let Some((tag, ttl)) = cacheable_tag(headers) else {
            return false;
        };
        let now = Instant::now();
        self.expires = self.expires.min(now + ttl);
        self.tag == tag && now < self.expires
    }
}

fn partial(start: u64, end: u64, total: u64) -> axum::http::response::Builder {
    Response::builder()
        .status(StatusCode::PARTIAL_CONTENT)
        .header(CONTENT_TYPE, "video/mp4")
        .header(ACCEPT_RANGES, "bytes")
        .header(CONTENT_RANGE, format!("bytes {start}-{end}/{total}"))
        .header(CONTENT_LENGTH, end - start + 1)
}

fn cacheable_tag(headers: &HeaderMap) -> Option<(HeaderValue, Duration)> {
    let mut ttl = PREFIX_TTL;
    for header in headers.get_all(CACHE_CONTROL) {
        for directive in header.to_str().ok()?.split(',') {
            let (key, value) = directive
                .trim()
                .split_once('=')
                .unwrap_or((directive.trim(), ""));
            match key.trim().to_ascii_lowercase().as_str() {
                "no-cache" | "no-store" => return None,
                "max-age" => {
                    let age = headers
                        .get(AGE)
                        .map_or(Some(0), |h| h.to_str().ok()?.parse::<u64>().ok())?;
                    let max_age = value.trim().trim_matches('"').parse::<u64>().ok()?;
                    ttl = ttl.min(Duration::from_secs(max_age.checked_sub(age)?));
                    if ttl < Duration::from_secs(5) {
                        return None;
                    }
                }
                _ => {}
            }
        }
    }
    let tag = headers.get(ETAG)?;
    let inner = tag.as_bytes().strip_prefix(b"\"")?.strip_suffix(b"\"")?;
    if headers.get_all(ETAG).iter().count() > 1
        || inner.iter().any(|&b| matches!(b, 0..=0x20 | b'"' | 0x7f))
    {
        return None;
    }
    Some((tag.clone(), ttl))
}

#[cfg(test)]
mod tests;
