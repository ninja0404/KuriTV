use anyhow::{anyhow, bail, ensure, Context, Result};
use reqwest::{
    dns::{Addrs, Name, Resolve, Resolving},
    header::{HeaderMap, CONTENT_RANGE},
    redirect::Policy,
    Client, Response, StatusCode,
};
use serde_json::Value;
use std::{net::IpAddr, sync::Arc, time::Duration};
use url::{Host, Url};

fn allowed_ip(addr: IpAddr) -> bool {
    match addr {
        IpAddr::V4(ip) => {
            let [a, b, ..] = ip.octets();
            !(ip.is_private()
                || ip.is_loopback()
                || ip.is_link_local()
                || ip.is_documentation()
                || a == 0
                || a >= 224
                || (a == 100 && (64..=127).contains(&b))
                || (a == 192 && b == 0 && ip.octets()[2] == 0))
        }
        IpAddr::V6(ip) => ip.to_ipv4_mapped().map_or_else(
            || {
                (ip.segments()[0] & 0xe000) == 0x2000
                    && !matches!(ip.segments(), [0x2001, 0xdb8 | 0, ..] | [0x2002, ..])
            },
            |v| allowed_ip(v.into()),
        ),
    }
}

struct Resolver;
impl Resolve for Resolver {
    fn resolve(&self, name: Name) -> Resolving {
        Box::pin(async move {
            let addresses: Vec<_> = tokio::net::lookup_host((name.as_str(), 0))
                .await?
                .filter(|a| allowed_ip(a.ip()))
                .collect();
            if addresses.is_empty() {
                return Err("没有可访问的公网地址".into());
            }
            Ok(Box::new(addresses.into_iter()) as Addrs)
        })
    }
}

pub fn validate_remote(url: &Url) -> Result<()> {
    ensure!(url.as_str().len() <= 8192, "链接过长");
    ensure!(
        matches!(url.scheme(), "https" | "http")
            && url.username().is_empty()
            && url.password().is_none(),
        "仅支持不带登录信息的 HTTP(S) 链接"
    );
    let allowed = match url.host() {
        Some(Host::Domain(name)) => {
            let name = name.trim_end_matches('.');
            name.contains('.') && !name.ends_with(".localhost") && !name.ends_with(".local")
        }
        Some(Host::Ipv4(ip)) => allowed_ip(ip.into()) && !matches!(ip.octets(), [198, 18 | 19, ..]),
        Some(Host::Ipv6(ip)) => {
            allowed_ip(ip.into())
                && !ip
                    .to_ipv4_mapped()
                    .is_some_and(|v| matches!(v.octets(), [198, 18 | 19, ..]))
        }
        None => false,
    };
    ensure!(allowed, "请使用公网地址");
    Ok(())
}

pub fn remote(input: &str) -> Result<Url> {
    ensure!(input.len() <= 8192, "链接过长");
    let url = Url::parse(input).context("链接格式错误")?;
    validate_remote(&url)?;
    Ok(url)
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ByteRange {
    pub start: u64,
    pub end: u64,
    pub total: u64,
}

pub fn parse_content_range(header: &str, size: Option<u64>) -> Result<ByteRange> {
    let (span, total) = header
        .trim()
        .strip_prefix("bytes ")
        .and_then(|s| s.split_once('/'))
        .context("分段头无效")?;
    let (first, last) = span.split_once('-').context("分段起点无效")?;
    let start: u64 = first.parse().context("分段起点无效")?;
    let end: u64 = last.parse().context("分段终点无效")?;
    let total: u64 = total.parse().context("分段总长无效")?;
    ensure!(start <= end && end < total, "分段范围无效");
    let expected = end - start + 1;
    ensure!(
        size.is_none_or(|n| n == expected),
        "分段长度与内容长度不匹配"
    );
    Ok(ByteRange { start, end, total })
}

pub fn complete_content_length(
    status: StatusCode,
    headers: &HeaderMap,
    size: Option<u64>,
) -> Result<Option<u64>> {
    match status {
        StatusCode::OK => Ok(size),
        StatusCode::PARTIAL_CONTENT => {
            let header = headers
                .get(CONTENT_RANGE)
                .and_then(|s| s.to_str().ok())
                .context("响应缺少分段信息")?;
            let range = parse_content_range(header, size)?;
            ensure!(
                range.start == 0 && range.end == range.total - 1,
                "响应不完整"
            );
            Ok(Some(range.total))
        }
        _ => bail!("响应状态不支持完整内容校验"),
    }
}

pub async fn check_public_host(url: &Url) -> Result<(), String> {
    if !matches!(url.host(), Some(Host::Domain(_))) {
        return validate_remote(url).map_err(|e| e.to_string());
    }
    let host = url.host_str().ok_or("视频地址无效")?;
    let addresses = tokio::time::timeout(
        Duration::from_secs(4),
        tokio::net::lookup_host((host, url.port_or_known_default().unwrap_or(443))),
    )
    .await
    .map_err(|_| "解析视频地址超时")?
    .map_err(|_| "无法解析视频地址")?;
    if addresses
        .map(|a| allowed_ip(a.ip()))
        .reduce(|prev, next| prev && next)
        != Some(true)
    {
        return Err("请使用公网视频地址".into());
    }
    Ok(())
}

pub fn client() -> Result<Client> {
    Ok(Client::builder()
        .user_agent(concat!(
            "KuriTV/",
            env!("CARGO_PKG_VERSION"),
            " (Desktop video player)"
        ))
        .connect_timeout(Duration::from_secs(7))
        .read_timeout(Duration::from_secs(20))
        .referer(false)
        .no_proxy()
        .dns_resolver(Arc::new(Resolver))
        .redirect(Policy::custom(|attempt| {
            if attempt.previous().len() >= 6 || validate_remote(attempt.url()).is_err() {
                attempt.error("重定向被拒绝")
            } else {
                attempt.follow()
            }
        }))
        .build()?)
}

pub async fn read_limited(mut res: Response, limit: usize) -> Result<Vec<u8>> {
    ensure!(
        res.content_length().is_none_or(|n| n <= limit as u64),
        "片源返回的内容过大"
    );
    let mut data = Vec::new();
    while let Some(chunk) = res.chunk().await? {
        ensure!(data.len() + chunk.len() <= limit, "片源返回的内容过大");
        data.extend_from_slice(&chunk);
    }
    Ok(data)
}

pub async fn text(client: &Client, url: Url) -> Result<(Url, String)> {
    validate_remote(&url)?;
    let response = client
        .get(url)
        .timeout(Duration::from_secs(14))
        .send()
        .await?
        .error_for_status()?;
    let base = response.url().clone();
    let raw = read_limited(response, 8 * 1024 * 1024).await?;
    let body = String::from_utf8(raw).context("片源编码不是 UTF-8")?;
    if body.trim_start().starts_with('<') {
        bail!("片源返回了网页，请检查接口或访问限制");
    }
    Ok((base, body.trim_start_matches('\u{feff}').to_string()))
}

pub async fn json(client: &Client, url: Url) -> Result<Value> {
    let (_, data) = text(client, url).await?;
    serde_json::from_str(&data).map_err(|_| anyhow!("片源未返回有效的 JSON 数据"))
}

pub fn message(e: &anyhow::Error) -> String {
    if let Some(e) = e.downcast_ref::<reqwest::Error>() {
        if let Some(code) = e.status() {
            return format!("片源返回 HTTP {}", code.as_u16());
        }
        if e.is_timeout() {
            return "连接片源超时".into();
        }
        if e.is_redirect() {
            return "片源重定向被拒绝，请检查链接".into();
        }
        if e.is_connect() {
            return "无法连接片源，请检查网络或更换片源".into();
        }
        return "媒体传输中断".into();
    }
    e.to_string()
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn public_urls_only() {
        for bad in [
            "file:///etc/passwd",
            "https://127.0.0.1",
            "https://localhost",
            "http://[::1]",
            "http://0x7f000001",
            "http://[::ffff:127.0.0.1]",
            "http://169.254.169.254",
            "http://10.0.0.4",
            "https://user:pw@media.example.org",
            "https://[::ffff:198.18.0.1]/",
            "https://198.19.2.3/",
        ] {
            assert!(remote(bad).is_err(), "{bad}");
        }
        assert!(remote("https://cdn.example.org/film.mp4?file=a").is_ok());
    }
}
