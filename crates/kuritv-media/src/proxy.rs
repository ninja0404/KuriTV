mod prefix;

use crate::hls;
use anyhow::{ensure, Context, Result};
use axum::{
    body::Body,
    extract::Request,
    http::{header::*, HeaderValue, Method, StatusCode},
    response::{IntoResponse, Response},
};
use kuritv_net::{self as net, complete_content_length, remote, validate_remote};
use prefix::PrefixCache;
use reqwest::Client;
use serde::Deserialize;
use std::time::Duration;

pub const HLS_ROUTE: &str = "/media/index.m3u8";

// 魔都资源缺图时返回 HTTP 200 和有效 PNG，按文件内容识别，避免误伤浅色海报。
const MISSING_POSTER_SHA256: &str =
    "8eee004b06cb26cfce72d1f9ed17904caf9898a9c49a58520847b43ce406f3d2";

#[derive(Deserialize)]
pub struct MediaParams {
    pub url: String,
    pub image: Option<u8>,
}

#[derive(Clone)]
pub struct MediaToken(pub String);

#[derive(Clone)]
pub struct MediaProxy {
    client: Client,
    media_base: String,
    prefix: PrefixCache,
}

impl MediaProxy {
    pub fn new(client: Client, media_base: impl Into<String>) -> Self {
        Self {
            client,
            media_base: media_base.into(),
            prefix: Default::default(),
        }
    }

    pub async fn handle(&self, params: MediaParams, req: Request) -> Response {
        match proxy(self, params, req).await {
            Ok(response) => response,
            Err(err) => {
                let status = if err
                    .downcast_ref::<reqwest::Error>()
                    .is_some_and(reqwest::Error::is_timeout)
                {
                    StatusCode::GATEWAY_TIMEOUT
                } else {
                    StatusCode::BAD_GATEWAY
                };
                (status, net::message(&err)).into_response()
            }
        }
    }
}

fn format_media_link(media_base: &str, target: &url::Url, token: Option<&MediaToken>) -> String {
    let mut query = url::form_urlencoded::Serializer::new(String::new());
    query.append_pair("url", target.as_str());
    if let Some(token) = token {
        query.append_pair("token", &token.0);
    }
    let suffix = if target
        .path()
        .rsplit_once('.')
        .is_some_and(|(_, ext)| ext.eq_ignore_ascii_case("m3u8"))
    {
        "/index.m3u8"
    } else {
        ""
    };
    format!("{media_base}{suffix}?{}", query.finish())
}

async fn proxy(s: &MediaProxy, p: MediaParams, req: Request) -> Result<Response> {
    let url = remote(&p.url)?;
    let is_image = p.image == Some(1);
    let path = url.path().to_ascii_lowercase();
    let is_manifest = path.ends_with(".m3u8");
    let head = req.method() == Method::HEAD;
    let mp4 = !head && !is_image && (path.ends_with(".mp4") || path.ends_with(".m4v"));
    let probe_range = if mp4 {
        if let Some(response) = s.prefix.serve(&s.client, &url, req.headers()) {
            return response;
        }
        prefix::probe_range(req.headers())
    } else {
        None
    };
    let mut call = s
        .client
        .request(req.method().clone(), url.clone())
        .header(ACCEPT_ENCODING, "identity");
    let probing = probe_range.is_some();
    if let Some(range) = probe_range {
        call = call.header(RANGE, range);
    } else if let Some(range) = req
        .headers()
        .get(RANGE)
        .filter(|_| !is_manifest && !is_image)
    {
        call = call.header(RANGE, range);
        if let Some(tag) = req.headers().get(IF_RANGE) {
            call = call.header(IF_RANGE, tag);
        }
    }
    if is_image || is_manifest {
        call = call.timeout(Duration::from_secs(15));
    }
    let res = call.send().await?;
    if mp4 {
        s.prefix.revalidate(&url, &res);
    }
    if !res.status().is_success() {
        let status = res.status();
        ensure!(!status.is_redirection(), "片源没有返回有效的重定向地址");
        let mut response = (status, format!("片源返回 HTTP {}", status.as_u16())).into_response();
        for name in [CONTENT_RANGE, ACCEPT_RANGES, RETRY_AFTER] {
            if let Some(value) = res.headers().get(&name) {
                response.headers_mut().insert(name, value.clone());
            }
        }
        return Ok(response);
    }
    let path = res.url().path().to_ascii_lowercase();
    let ct = res
        .headers()
        .get(CONTENT_TYPE)
        .and_then(|s| s.to_str().ok())
        .unwrap_or("application/octet-stream")
        .to_lowercase();
    if is_image {
        ensure!(ct.starts_with("image/") && !ct.contains("svg"), "无效封面");
        if head {
            return Ok(([(CONTENT_TYPE, ct)], ()).into_response());
        }
        let bytes = net::read_limited(res, 8 * 1024 * 1024).await?;
        if bytes.len() == 4570
            && hex::encode(ring::digest::digest(&ring::digest::SHA256, &bytes))
                == MISSING_POSTER_SHA256
        {
            return Ok(StatusCode::NOT_FOUND.into_response());
        }
        return Ok(([(CONTENT_TYPE, ct)], bytes).into_response());
    }
    ensure!(
        !ct.contains("text/html") && !ct.contains("json"),
        "该地址未返回视频"
    );
    if is_manifest || path.ends_with(".m3u8") || ct.contains("mpegurl") {
        let headers = [(CONTENT_TYPE, "application/vnd.apple.mpegurl")];
        if head {
            return Ok((headers, ()).into_response());
        }
        let expected = complete_content_length(res.status(), res.headers(), res.content_length())
            .context("片源未返回完整的 HLS 清单")?;
        let base = res.url().clone();
        let raw = net::read_limited(res, 6 * 1024 * 1024).await?;
        ensure!(
            expected.is_none_or(|n| raw.len() as u64 == n),
            "片源未返回完整的 HLS 清单"
        );
        let text = std::str::from_utf8(&raw).context("HLS 清单编码无效")?;
        let media_base = match s.media_base.as_str() {
            "./media" if req.uri().path().ends_with(HLS_ROUTE) => "../media",
            base => base,
        };
        let token = req.extensions().get::<MediaToken>();
        let body = hls::rewrite(&base, text, |segment| {
            validate_remote(&segment)?;
            Ok(format_media_link(media_base, &segment, token))
        })?;
        let mut response = (headers, body).into_response();
        if token.is_some() {
            response
                .headers_mut()
                .insert(CACHE_CONTROL, HeaderValue::from_static("private, no-store"));
        }
        return Ok(response);
    }
    if probing && res.status() == StatusCode::PARTIAL_CONTENT {
        return s.prefix.probe(url, res).await;
    }
    let mut builder = Response::builder().status(res.status());
    for name in [
        ACCEPT_RANGES,
        CONTENT_LENGTH,
        CONTENT_RANGE,
        ETAG,
        LAST_MODIFIED,
    ] {
        if let Some(value) = res.headers().get(&name) {
            builder = builder.header(name, value);
        }
    }
    let mime = if ct.starts_with("video/") || ct.starts_with("audio/") || ct.starts_with("text/vtt")
    {
        ct.as_str()
    } else {
        match path.rsplit('.').next() {
            Some("mp4" | "m4v" | "m4s") => "video/mp4",
            Some("ts") => "video/mp2t",
            Some("mov") => "video/quicktime",
            Some("webm") => "video/webm",
            Some("vtt") => "text/vtt",
            _ => "application/octet-stream",
        }
    };
    Ok(builder
        .header(CONTENT_TYPE, mime)
        .body(Body::from_stream(res.bytes_stream()))?)
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::{
        extract::{Query as Params, State},
        routing::get,
        Router,
    };
    use tokio::net::TcpListener;

    pub(super) async fn spawn_proxy(
        client: Client,
        relative_base: bool,
    ) -> (String, tokio::task::JoinHandle<()>) {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let endpoint = format!("http://{addr}");
        let media_base = if relative_base {
            "./media".to_string()
        } else {
            format!("{endpoint}/media")
        };
        let proxy = MediaProxy::new(client, media_base);
        let app =
            Router::new()
                .route(
                    "/media",
                    get(
                        |State(p): State<MediaProxy>,
                         Params(q): Params<MediaParams>,
                         req: Request| async move { p.handle(q, req).await },
                    ),
                )
                .with_state(proxy);
        let task = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        (endpoint, task)
    }

    #[tokio::test]
    async fn supports_relative_hls_rewrite_base_for_web_nodes() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let upstream = Router::new().route(
            "/v/index.m3u8",
            get(|| async {
                "#EXTM3U\n#EXTINF:4,\nseg.ts?a=1\n#EXT-X-RENDITION-REPORT:URI=\"audio.M3U8?a=2\""
            }),
        );
        let up_task = tokio::spawn(async move { axum::serve(listener, upstream).await.unwrap() });
        let client = Client::builder()
            .no_proxy()
            .resolve("media.test", addr)
            .build()
            .unwrap();
        let (endpoint, proxy_task) = spawn_proxy(client, true).await;
        let text = Client::builder()
            .no_proxy()
            .build()
            .unwrap()
            .get(format!(
                "{endpoint}/media?url=http://media.test:{}/v/index.m3u8",
                addr.port()
            ))
            .send()
            .await
            .unwrap()
            .text()
            .await
            .unwrap();
        assert!(text.contains("./media?url=http%3A%2F%2Fmedia.test"));
        assert!(text.contains("seg.ts%3Fa%3D1"));
        assert!(text.contains("URI=\"./media/index.m3u8?url=http%3A%2F%2Fmedia.test"));
        assert!(text.contains("audio.M3U8%3Fa%3D2"));
        up_task.abort();
        proxy_task.abort();
    }

    #[tokio::test]
    async fn manifest_accepts_full_range_206_and_rejects_partial_206() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let body = "#EXTM3U\n#EXTINF:4,\nseg.ts\n#EXT-X-ENDLIST";
        let full_range = format!("bytes 0-{}/{}", body.len() - 1, body.len());
        let upstream = Router::new()
            .route(
                "/full.m3u8",
                get(move || {
                    let range = full_range.clone();
                    async move { (StatusCode::PARTIAL_CONTENT, [(CONTENT_RANGE, range)], body) }
                }),
            )
            .route(
                "/partial.m3u8",
                get(move || async move {
                    (
                        StatusCode::PARTIAL_CONTENT,
                        [(CONTENT_RANGE, format!("bytes 0-10/{}", body.len()))],
                        &body[..11],
                    )
                }),
            )
            .route(
                "/no-range.m3u8",
                get(move || async move { (StatusCode::PARTIAL_CONTENT, body) }),
            );
        let up_task = tokio::spawn(async move { axum::serve(listener, upstream).await.unwrap() });
        let client = Client::builder()
            .no_proxy()
            .resolve("media.test", addr)
            .build()
            .unwrap();
        let (endpoint, proxy_task) = spawn_proxy(client, true).await;
        let caller = Client::builder().no_proxy().build().unwrap();
        let ok = caller
            .get(format!(
                "{endpoint}/media?url=http://media.test:{}/full.m3u8",
                addr.port()
            ))
            .send()
            .await
            .unwrap();
        assert_eq!(ok.status(), StatusCode::OK);
        assert!(ok.text().await.unwrap().contains("seg.ts"));
        for bad in ["/partial.m3u8", "/no-range.m3u8"] {
            let res = caller
                .get(format!(
                    "{endpoint}/media?url=http://media.test:{}{bad}",
                    addr.port()
                ))
                .send()
                .await
                .unwrap();
            assert_eq!(res.status(), StatusCode::BAD_GATEWAY, "{bad}");
        }
        up_task.abort();
        proxy_task.abort();
    }
}
