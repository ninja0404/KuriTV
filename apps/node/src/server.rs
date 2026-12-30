use crate::{
    auth::{self, AuthState},
    config::NodeConfig,
};
use anyhow::Result;
use axum::{
    extract::{Request, State},
    http::{header::*, Extensions, HeaderMap, HeaderValue, Method, StatusCode, Version},
    middleware::{self, Next},
    response::{IntoResponse, Response},
    routing::{get, post},
    Router,
};
use kuritv_domain::{NodeCapabilities, NodeInfo};
use kuritv_net as net;
use kuritv_router::{build_api_router, build_public_router, CoreRouterState};
use reqwest::Client;
use std::{sync::Arc, time::Duration};
use tower_governor::{
    governor::GovernorConfigBuilder,
    key_extractor::{KeyExtractor, PeerIpKeyExtractor, SmartIpKeyExtractor},
    GovernorLayer,
};
use tower_http::{
    compression::{
        predicate::{DefaultPredicate, Predicate},
        CompressionLayer,
    },
    services::{ServeDir, ServeFile},
    trace::{DefaultOnFailure, DefaultOnResponse, TraceLayer},
    LatencyUnit,
};
use tracing::Level;

const LOGIN_RATE_LIMIT_BURST: u32 = 10;
const LOGIN_RATE_LIMIT_PERIOD: Duration = Duration::from_secs(3);

const SKIP_COMPRESSION_PREFIXES: &[&str] = &[
    "video/",
    "audio/",
    "image/",
    "text/event-stream",
    "application/vnd.apple.mpegurl",
    "application/x-mpegurl",
    "application/octet-stream",
];

#[derive(Clone)]
struct CorsPolicy {
    allowed: Arc<Vec<String>>,
}

impl CorsPolicy {
    fn allows(&self, origin: &str) -> bool {
        if self.allowed.is_empty() {
            return cfg!(debug_assertions)
                && (origin.starts_with("http://localhost:")
                    || origin.starts_with("http://127.0.0.1:"));
        }
        self.allowed
            .iter()
            .any(|entry| entry == "*" || entry == origin)
    }
}

async fn cors(State(policy): State<CorsPolicy>, req: Request, next: Next) -> Response {
    let origin = req.headers().get(ORIGIN).cloned();
    let mut allow_origin = None;
    if let Some(value) = &origin {
        let host = value.to_str().unwrap_or("");
        if policy.allows(host) {
            allow_origin = Some(value.clone());
        } else if req.uri().path().starts_with("/api/") {
            // Same-origin browser POST requests may also send Origin; only block explicit cross-origin mismatches when Host differs.
            let same_host = req
                .headers()
                .get(HOST)
                .and_then(|h| h.to_str().ok())
                .is_some_and(|h| host == format!("http://{h}") || host == format!("https://{h}"));
            if !same_host {
                return StatusCode::FORBIDDEN.into_response();
            }
            allow_origin = Some(value.clone());
        }
    }
    let mut response = if req.method() == Method::OPTIONS {
        StatusCode::NO_CONTENT.into_response()
    } else {
        next.run(req).await
    };
    let h = response.headers_mut();
    if let Some(value) = allow_origin {
        h.insert(ACCESS_CONTROL_ALLOW_ORIGIN, value);
        h.insert(
            ACCESS_CONTROL_ALLOW_CREDENTIALS,
            HeaderValue::from_static("true"),
        );
        h.append(VARY, HeaderValue::from_static("Origin"));
    }
    h.insert(
        ACCESS_CONTROL_ALLOW_METHODS,
        HeaderValue::from_static("GET, POST, HEAD, OPTIONS"),
    );
    h.insert(
        ACCESS_CONTROL_ALLOW_HEADERS,
        HeaderValue::from_static("Content-Type, Authorization, Range, If-Range"),
    );
    h.insert(
        ACCESS_CONTROL_EXPOSE_HEADERS,
        HeaderValue::from_static(
            "Content-Length, Content-Range, Accept-Ranges, ETag, Last-Modified, Retry-After",
        ),
    );
    h.insert(X_CONTENT_TYPE_OPTIONS, HeaderValue::from_static("nosniff"));
    h.insert(REFERRER_POLICY, HeaderValue::from_static("no-referrer"));
    response
}

fn allow_compression(
    status: StatusCode,
    _version: Version,
    headers: &HeaderMap,
    _extensions: &Extensions,
) -> bool {
    if status == StatusCode::PARTIAL_CONTENT || headers.contains_key(CONTENT_RANGE) {
        return false;
    }
    let Some(ct) = headers
        .get(CONTENT_TYPE)
        .and_then(|value| value.to_str().ok())
    else {
        return true;
    };
    let mime = ct.trim().to_ascii_lowercase();
    !SKIP_COMPRESSION_PREFIXES
        .iter()
        .any(|prefix| mime.starts_with(prefix))
}

fn with_governor<K>(router: Router, extractor: K, period: Duration, burst_size: u32) -> Router
where
    K: KeyExtractor + Send + Sync + 'static,
    K::Key: Send + Sync + 'static,
{
    let config = Arc::new(
        GovernorConfigBuilder::default()
            .key_extractor(extractor)
            .period(period)
            .burst_size(burst_size)
            .finish()
            .expect("non-zero rate limit configuration"),
    );
    router.layer(GovernorLayer::new(config))
}

fn apply_rate_limit(
    router: Router,
    trust_proxy: bool,
    period: Duration,
    burst_size: u32,
) -> Router {
    if trust_proxy {
        with_governor(router, SmartIpKeyExtractor, period, burst_size)
    } else {
        with_governor(router, PeerIpKeyExtractor, period, burst_size)
    }
}

fn api_rate_limit_params(per_min: u32) -> (Duration, u32) {
    let period_ns = (60_000_000_000u64 / u64::from(per_min)).max(1);
    let burst = (per_min / 4).clamp(10, 120).min(per_min).max(1);
    (Duration::from_nanos(period_ns), burst)
}

pub fn build_app(cfg: &NodeConfig) -> Result<Router> {
    build_app_with_client(cfg, net::client()?)
}

pub fn build_app_with_client(cfg: &NodeConfig, client: Client) -> Result<Router> {
    let auth_state = AuthState::new(cfg.password.as_deref(), cfg.secret.as_deref());
    let node_info = NodeInfo {
        name: cfg.node_name.clone(),
        version: env!("CARGO_PKG_VERSION").into(),
        mode: "node".into(),
        auth_required: auth_state.required(),
        capabilities: NodeCapabilities {
            proxy: cfg.enable_proxy,
            stream_search: true,
            downloads: false,
            sync: false,
        },
    };
    let core_state = CoreRouterState::new(client, "./media", node_info, cfg.enable_cache);

    let public_core = build_public_router(core_state.clone());
    let mut api_core = build_api_router(core_state);
    let mut login_route = Router::new()
        .route("/auth/login", post(auth::login))
        .with_state(auth_state.clone());
    let other_auth_routes = Router::new()
        .route("/auth/status", get(auth::status))
        .route("/auth/logout", post(auth::logout))
        .with_state(auth_state.clone());

    if cfg.rate_limit_per_min > 0 {
        let (api_period, api_burst) = api_rate_limit_params(cfg.rate_limit_per_min);
        api_core = apply_rate_limit(api_core, cfg.trust_proxy, api_period, api_burst);
        login_route = apply_rate_limit(
            login_route,
            cfg.trust_proxy,
            LOGIN_RATE_LIMIT_PERIOD,
            LOGIN_RATE_LIMIT_BURST,
        );
    }

    let api = public_core
        .merge(api_core)
        .merge(login_route)
        .merge(other_auth_routes)
        .layer(middleware::from_fn_with_state(
            auth_state,
            auth::require_auth,
        ));

    let mut app = Router::new().nest("/api", api);
    if let Some(dir) = cfg.static_dir.as_ref().filter(|d| d.is_dir()) {
        let index = dir.join("index.html");
        let service = ServeDir::new(dir).fallback(ServeFile::new(index));
        app = app.fallback_service(service);
    } else {
        app = app.route(
            "/",
            get(|| async { "KuriTV Node is running. API available at /api/node" }),
        );
    }

    let compression =
        CompressionLayer::new().compress_when(DefaultPredicate::new().and(allow_compression));
    let cors_policy = CorsPolicy {
        allowed: Arc::new(cfg.cors_origins.clone()),
    };
    let trace_layer = TraceLayer::new_for_http()
        .make_span_with(|req: &Request| {
            // Log only method and path so query tokens, upstream URLs, and auth credentials never appear in logs.
            tracing::info_span!(
                "http_request",
                method = %req.method(),
                path = %req.uri().path(),
            )
        })
        .on_request(())
        .on_response(
            DefaultOnResponse::new()
                .level(Level::INFO)
                .latency_unit(LatencyUnit::Millis),
        )
        .on_failure(DefaultOnFailure::new().level(Level::WARN));

    Ok(app
        .layer(compression)
        .layer(middleware::from_fn_with_state(cors_policy, cors))
        .layer(trace_layer))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::net::SocketAddr;
    use tokio::net::TcpListener;

    async fn spawn(cfg: NodeConfig) -> (String, tokio::task::JoinHandle<()>) {
        spawn_with_client(cfg, net::client().unwrap()).await
    }

    async fn spawn_with_client(
        cfg: NodeConfig,
        client: Client,
    ) -> (String, tokio::task::JoinHandle<()>) {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let app = build_app_with_client(&cfg, client).unwrap();
        let task = tokio::spawn(async move {
            axum::serve(
                listener,
                app.into_make_service_with_connect_info::<SocketAddr>(),
            )
            .await
            .unwrap()
        });
        (format!("http://{addr}"), task)
    }

    #[test]
    fn compression_predicate_skips_partial_range_and_media_mimes() {
        let extensions = Extensions::new();
        let mut json_headers = HeaderMap::new();
        json_headers.insert(CONTENT_TYPE, HeaderValue::from_static("application/json"));
        assert!(allow_compression(
            StatusCode::OK,
            Version::HTTP_11,
            &json_headers,
            &extensions
        ));
        assert!(!allow_compression(
            StatusCode::PARTIAL_CONTENT,
            Version::HTTP_11,
            &json_headers,
            &extensions
        ));

        let mut ranged = json_headers.clone();
        ranged.insert(CONTENT_RANGE, HeaderValue::from_static("bytes 0-9/100"));
        assert!(!allow_compression(
            StatusCode::OK,
            Version::HTTP_11,
            &ranged,
            &extensions
        ));

        for mime in [
            "video/mp4",
            "video/mp2t",
            "audio/aac",
            "image/png",
            "image/svg+xml",
            "text/event-stream; charset=utf-8",
            "application/vnd.apple.mpegurl",
            "application/x-mpegurl",
            "application/octet-stream",
        ] {
            let mut headers = HeaderMap::new();
            headers.insert(CONTENT_TYPE, HeaderValue::from_str(mime).unwrap());
            assert!(
                !allow_compression(StatusCode::OK, Version::HTTP_11, &headers, &extensions),
                "expected compression to be skipped for {mime}"
            );
        }

        for mime in [
            "application/json; charset=utf-8",
            "text/html; charset=utf-8",
            "application/javascript",
            "text/css",
        ] {
            let mut headers = HeaderMap::new();
            headers.insert(CONTENT_TYPE, HeaderValue::from_str(mime).unwrap());
            assert!(
                allow_compression(StatusCode::OK, Version::HTTP_11, &headers, &extensions),
                "expected compression to be allowed for {mime}"
            );
        }
    }

    #[tokio::test]
    async fn zero_config_node_serves_metadata_and_static_spa_fallback() {
        let temp = tempfile::tempdir().unwrap();
        std::fs::write(
            temp.path().join("index.html"),
            "<!doctype html><title>KuriTV Web</title>",
        )
        .unwrap();
        let cfg = NodeConfig {
            static_dir: Some(temp.path().into()),
            ..Default::default()
        };
        let (base, task) = spawn(cfg).await;
        let client = Client::builder().no_proxy().build().unwrap();

        let info_text = client
            .get(format!("{base}/api/node"))
            .send()
            .await
            .unwrap()
            .text()
            .await
            .unwrap();
        let info: NodeInfo = serde_json::from_str(&info_text).unwrap();
        assert_eq!(info.mode, "node");
        assert!(!info.auth_required);
        assert!(info.capabilities.proxy);

        let spa = client
            .get(format!("{base}/channel/tv"))
            .send()
            .await
            .unwrap()
            .text()
            .await
            .unwrap();
        assert!(spa.contains("KuriTV Web"));
        task.abort();
    }

    #[tokio::test]
    async fn json_and_static_responses_compress_with_gzip_and_brotli() {
        let temp = tempfile::tempdir().unwrap();
        let html = format!(
            "<!doctype html><title>KuriTV Web</title>{}",
            "a".repeat(256)
        );
        let js = format!("export const pad = '{}';", "b".repeat(256));
        let css = format!(".app {{ content: '{}'; }}", "c".repeat(256));
        std::fs::write(temp.path().join("index.html"), &html).unwrap();
        std::fs::write(temp.path().join("app.js"), &js).unwrap();
        std::fs::write(temp.path().join("app.css"), &css).unwrap();
        let cfg = NodeConfig {
            static_dir: Some(temp.path().into()),
            ..Default::default()
        };
        let (base, task) = spawn(cfg).await;
        let client = Client::builder().no_proxy().build().unwrap();

        let gzip_res = client
            .get(format!("{base}/api/node"))
            .header(ACCEPT_ENCODING, "gzip")
            .send()
            .await
            .unwrap();
        assert_eq!(gzip_res.status(), StatusCode::OK);
        assert_eq!(
            gzip_res
                .headers()
                .get(CONTENT_ENCODING)
                .and_then(|v| v.to_str().ok()),
            Some("gzip")
        );
        let gzip_bytes = gzip_res.bytes().await.unwrap();
        assert!(gzip_bytes.starts_with(&[0x1f, 0x8b]));

        let br_res = client
            .get(format!("{base}/api/node"))
            .header(ACCEPT_ENCODING, "br")
            .send()
            .await
            .unwrap();
        assert_eq!(br_res.status(), StatusCode::OK);
        assert_eq!(
            br_res
                .headers()
                .get(CONTENT_ENCODING)
                .and_then(|v| v.to_str().ok()),
            Some("br")
        );

        for path in ["/", "/app.js", "/app.css"] {
            let static_res = client
                .get(format!("{base}{path}"))
                .header(ACCEPT_ENCODING, "gzip")
                .send()
                .await
                .unwrap();
            assert_eq!(static_res.status(), StatusCode::OK);
            assert_eq!(
                static_res
                    .headers()
                    .get(CONTENT_ENCODING)
                    .and_then(|v| v.to_str().ok()),
                Some("gzip"),
                "expected gzip compression for {path}"
            );
        }
        task.abort();
    }

    #[tokio::test]
    async fn media_partial_content_and_sse_responses_are_never_compressed() {
        let upstream = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let upstream_addr = upstream.local_addr().unwrap();
        let segment_payload = "0123456789abcdef".repeat(16);
        let partial_payload = segment_payload.clone();
        let manifest_payload = format!(
            "#EXTM3U\n#EXT-X-VERSION:3\n#EXT-X-TARGETDURATION:4\n#EXTINF:4,\n{}\n#EXT-X-ENDLIST\n",
            "seg.ts?padding=0123456789abcdef"
        );
        let sources = Router::new()
            .route(
                "/clip.mp4",
                get(move |headers: HeaderMap| {
                    let body = partial_payload.clone();
                    async move {
                        if headers.contains_key(RANGE) {
                            (
                                StatusCode::PARTIAL_CONTENT,
                                [
                                    (CONTENT_TYPE, "video/mp4"),
                                    (CONTENT_RANGE, "bytes 0-255/1024"),
                                ],
                                body,
                            )
                                .into_response()
                        } else {
                            ([(CONTENT_TYPE, "video/mp4")], body).into_response()
                        }
                    }
                }),
            )
            .route(
                "/stream.m3u8",
                get(move || {
                    let body = manifest_payload.clone();
                    async move { ([(CONTENT_TYPE, "application/vnd.apple.mpegurl")], body) }
                }),
            );
        let origin = tokio::spawn(async move { axum::serve(upstream, sources).await.unwrap() });

        let client = Client::builder()
            .no_proxy()
            .resolve("media.test", upstream_addr)
            .build()
            .unwrap();
        let (base, task) = spawn_with_client(NodeConfig::default(), client.clone()).await;

        let partial = client
            .get(format!(
                "{base}/api/media?url=http://media.test:{}/clip.mp4",
                upstream_addr.port()
            ))
            .header(RANGE, "bytes=0-255")
            .header(ACCEPT_ENCODING, "gzip, br")
            .send()
            .await
            .unwrap();
        assert_eq!(partial.status(), StatusCode::PARTIAL_CONTENT);
        assert!(partial.headers().get(CONTENT_RANGE).is_some());
        assert!(partial.headers().get(CONTENT_ENCODING).is_none());
        assert_eq!(partial.text().await.unwrap(), segment_payload);

        let full_video = client
            .get(format!(
                "{base}/api/media?url=http://media.test:{}/clip.mp4",
                upstream_addr.port()
            ))
            .header(ACCEPT_ENCODING, "gzip, br")
            .send()
            .await
            .unwrap();
        assert_eq!(full_video.status(), StatusCode::OK);
        assert!(full_video.headers().get(CONTENT_ENCODING).is_none());
        assert_eq!(full_video.text().await.unwrap(), segment_payload);

        let manifest = client
            .get(format!(
                "{base}/api/media/index.m3u8?url=http://media.test:{}/stream.m3u8",
                upstream_addr.port()
            ))
            .header(ACCEPT_ENCODING, "gzip, br")
            .send()
            .await
            .unwrap();
        assert_eq!(manifest.status(), StatusCode::OK);
        assert!(manifest.headers().get(CONTENT_ENCODING).is_none());
        assert!(manifest.text().await.unwrap().contains("#EXTM3U"));

        let sse = client
            .post(format!("{base}/api/search/stream"))
            .header(CONTENT_TYPE, "application/json")
            .header(ACCEPT_ENCODING, "gzip, br")
            .body(r#"{"queries":[{"kind":"unsupported","url":"","query":"test","page":1}]}"#)
            .send()
            .await
            .unwrap();
        assert_eq!(sse.status(), StatusCode::OK);
        assert!(sse.headers().get(CONTENT_ENCODING).is_none());
        let sse_body = sse.text().await.unwrap();
        assert!(sse_body.contains("event: done"));

        let check_sse = client
            .post(format!("{base}/api/sources/check/stream"))
            .header(CONTENT_TYPE, "application/json")
            .header(ACCEPT_ENCODING, "gzip, br")
            .body(
                r#"{"sources":[{"name":"bad","kind":"unsupported","url":"https://bad.test/api"}]}"#,
            )
            .send()
            .await
            .unwrap();
        assert_eq!(check_sse.status(), StatusCode::OK);
        assert!(check_sse.headers().get(CONTENT_ENCODING).is_none());
        assert_eq!(
            check_sse
                .headers()
                .get(CACHE_CONTROL)
                .and_then(|v| v.to_str().ok()),
            Some("no-store")
        );
        let check_body = check_sse.text().await.unwrap();
        assert!(check_body.contains("event: result"));
        assert!(check_body.contains("event: done"));

        task.abort();
        origin.abort();
    }

    #[tokio::test]
    async fn login_and_api_are_rate_limited_while_health_node_media_and_static_are_exempt() {
        let upstream = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let upstream_addr = upstream.local_addr().unwrap();
        let sources = Router::new().route(
            "/seg.ts",
            get(|| async { ([(CONTENT_TYPE, "video/mp2t")], "segment") }),
        );
        let origin = tokio::spawn(async move { axum::serve(upstream, sources).await.unwrap() });

        let temp = tempfile::tempdir().unwrap();
        std::fs::write(temp.path().join("index.html"), "<!doctype html>ok").unwrap();

        let cfg = NodeConfig {
            password: Some("secret-pass".into()),
            static_dir: Some(temp.path().into()),
            rate_limit_per_min: 3,
            ..Default::default()
        };
        let token = AuthState::new(cfg.password.as_deref(), None).issue_token();
        let client = Client::builder()
            .no_proxy()
            .resolve("media.test", upstream_addr)
            .build()
            .unwrap();
        let (base, task) = spawn_with_client(cfg, client.clone()).await;

        for _ in 0..LOGIN_RATE_LIMIT_BURST {
            let res = client
                .post(format!("{base}/api/auth/login"))
                .header(CONTENT_TYPE, "application/json")
                .body(r#"{"password":"wrong"}"#)
                .send()
                .await
                .unwrap();
            assert_eq!(res.status(), StatusCode::UNAUTHORIZED);
        }

        let limited = client
            .post(format!("{base}/api/auth/login"))
            .header(CONTENT_TYPE, "application/json")
            .header("x-forwarded-for", "198.51.100.77")
            .body(r#"{"password":"wrong"}"#)
            .send()
            .await
            .unwrap();
        assert_eq!(limited.status(), StatusCode::TOO_MANY_REQUESTS);
        assert!(limited.headers().contains_key(RETRY_AFTER));

        for _ in 0..3 {
            let res = client
                .get(format!("{base}/api/charts/invalid"))
                .header(AUTHORIZATION, format!("Bearer {token}"))
                .send()
                .await
                .unwrap();
            assert_eq!(res.status(), StatusCode::BAD_REQUEST);
        }
        let api_limited = client
            .get(format!("{base}/api/charts/invalid"))
            .header(AUTHORIZATION, format!("Bearer {token}"))
            .send()
            .await
            .unwrap();
        assert_eq!(api_limited.status(), StatusCode::TOO_MANY_REQUESTS);

        for _ in 0..20 {
            let health = client
                .get(format!("{base}/api/health"))
                .send()
                .await
                .unwrap();
            assert_eq!(health.status(), StatusCode::OK);
            let node = client.get(format!("{base}/api/node")).send().await.unwrap();
            assert_eq!(node.status(), StatusCode::OK);
            let media = client
                .get(format!(
                    "{base}/api/media?url=http://media.test:{}/seg.ts",
                    upstream_addr.port()
                ))
                .header(AUTHORIZATION, format!("Bearer {token}"))
                .send()
                .await
                .unwrap();
            assert_eq!(media.status(), StatusCode::OK);
            let page = client.get(format!("{base}/")).send().await.unwrap();
            assert_eq!(page.status(), StatusCode::OK);
        }
        task.abort();
        origin.abort();
    }

    #[tokio::test]
    async fn trust_proxy_and_rate_limit_disable_behave_as_configured() {
        let disabled_cfg = NodeConfig {
            password: Some("secret-pass".into()),
            rate_limit_per_min: 0,
            ..Default::default()
        };
        let (disabled_base, disabled_task) = spawn(disabled_cfg).await;
        let client = Client::builder().no_proxy().build().unwrap();
        for _ in 0..15 {
            let res = client
                .post(format!("{disabled_base}/api/auth/login"))
                .header(CONTENT_TYPE, "application/json")
                .body(r#"{"password":"wrong"}"#)
                .send()
                .await
                .unwrap();
            assert_eq!(res.status(), StatusCode::UNAUTHORIZED);
        }
        disabled_task.abort();

        let proxy_cfg = NodeConfig {
            password: Some("secret-pass".into()),
            trust_proxy: true,
            ..Default::default()
        };
        let (proxy_base, proxy_task) = spawn(proxy_cfg).await;
        for _ in 0..LOGIN_RATE_LIMIT_BURST {
            let res = client
                .post(format!("{proxy_base}/api/auth/login"))
                .header(CONTENT_TYPE, "application/json")
                .header("x-forwarded-for", "203.0.113.10")
                .body(r#"{"password":"wrong"}"#)
                .send()
                .await
                .unwrap();
            assert_eq!(res.status(), StatusCode::UNAUTHORIZED);
        }
        let blocked = client
            .post(format!("{proxy_base}/api/auth/login"))
            .header(CONTENT_TYPE, "application/json")
            .header("x-forwarded-for", "203.0.113.10")
            .body(r#"{"password":"wrong"}"#)
            .send()
            .await
            .unwrap();
        assert_eq!(blocked.status(), StatusCode::TOO_MANY_REQUESTS);

        let other_ip = client
            .post(format!("{proxy_base}/api/auth/login"))
            .header(CONTENT_TYPE, "application/json")
            .header("x-forwarded-for", "203.0.113.11")
            .body(r#"{"password":"wrong"}"#)
            .send()
            .await
            .unwrap();
        assert_eq!(other_ip.status(), StatusCode::UNAUTHORIZED);
        proxy_task.abort();
    }

    #[tokio::test]
    async fn password_auth_protects_api_and_accepts_cookie_or_bearer() {
        let cfg = NodeConfig {
            password: Some("secret-pass".into()),
            ..Default::default()
        };
        let (base, task) = spawn(cfg).await;
        let client = Client::builder().no_proxy().build().unwrap();

        let blocked = client
            .get(format!("{base}/api/charts/tv"))
            .send()
            .await
            .unwrap();
        assert_eq!(blocked.status(), StatusCode::UNAUTHORIZED);

        let wrong = client
            .post(format!("{base}/api/auth/login"))
            .header(CONTENT_TYPE, "application/json")
            .body(r#"{"password":"wrong"}"#)
            .send()
            .await
            .unwrap();
        assert_eq!(wrong.status(), StatusCode::UNAUTHORIZED);

        let ok = client
            .post(format!("{base}/api/auth/login"))
            .header(CONTENT_TYPE, "application/json")
            .body(r#"{"password":"secret-pass"}"#)
            .send()
            .await
            .unwrap();
        assert_eq!(ok.status(), StatusCode::OK);
        let cookie = ok.headers()[SET_COOKIE].to_str().unwrap().to_string();
        assert!(cookie.contains("kuritv_session="));
        let body: serde_json::Value = serde_json::from_str(&ok.text().await.unwrap()).unwrap();
        let token = body["token"].as_str().unwrap();

        let status: serde_json::Value = serde_json::from_str(
            &client
                .get(format!("{base}/api/auth/status"))
                .header(AUTHORIZATION, format!("Bearer {token}"))
                .send()
                .await
                .unwrap()
                .text()
                .await
                .unwrap(),
        )
        .unwrap();
        assert_eq!(status["required"], true);
        assert_eq!(status["authenticated"], true);

        let status_cookie: serde_json::Value = serde_json::from_str(
            &client
                .get(format!("{base}/api/auth/status"))
                .header(COOKIE, cookie.split(';').next().unwrap())
                .send()
                .await
                .unwrap()
                .text()
                .await
                .unwrap(),
        )
        .unwrap();
        assert_eq!(status_cookie["authenticated"], true);
        task.abort();
    }

    #[tokio::test]
    async fn nested_hls_keeps_node_prefix_and_only_verified_query_credentials() {
        let upstream = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let upstream_addr = upstream.local_addr().unwrap();
        let sources = Router::new().fallback(|req: Request| async move {
            assert!(!req.headers().contains_key(AUTHORIZATION));
            assert!(!req.headers().contains_key(COOKIE));
            match req.uri().to_string().as_str() {
                "/main.m3u8" => "#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=1000\nsub/MID.M3U8?sig=2",
                "/sub/MID.M3U8?sig=2" => "#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=1000\n../list.m3u8",
                "/list.m3u8" => "#EXTM3U\n#EXT-X-MAP:URI=\"init.mp4\"\n#EXT-X-KEY:METHOD=AES-128,URI=\"key\"\n#EXTINF:4,\nseg.ts?token=upstream&sig=%2B",
                "/init.mp4" | "/key" | "/seg.ts?token=upstream&sig=%2B" => "ok",
                _ => panic!("unexpected upstream request"),
            }
        });
        let origin = tokio::spawn(async move { axum::serve(upstream, sources).await.unwrap() });
        let cfg = NodeConfig {
            password: Some("node-test".into()),
            cors_origins: vec!["https://viewer.test".into()],
            ..Default::default()
        };
        let token = AuthState::new(cfg.password.as_deref(), None).issue_token();
        let client = Client::builder()
            .no_proxy()
            .resolve("cdn.test", upstream_addr)
            .build()
            .unwrap();
        let node = build_app_with_client(&cfg, client.clone()).unwrap();
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let server = tokio::spawn(async move {
            axum::serve(
                listener,
                node.clone()
                    .nest("/mount", node)
                    .into_make_service_with_connect_info::<SocketAddr>(),
            )
            .await
            .unwrap()
        });
        for (base, entry) in [
            ("/api/media", "/index.m3u8"),
            ("/mount/api/media", "/index.m3u8"),
            ("/mount/api/media", ""),
        ] {
            let mut root = reqwest::Url::parse(&format!("http://{address}{base}{entry}")).unwrap();
            root.query_pairs_mut().append_pair(
                "url",
                &format!("http://cdn.test:{}/main.m3u8", upstream_addr.port()),
            );
            assert_hls_chain(&client, root, base, &token).await;
        }
        server.abort();
        origin.abort();
    }

    async fn assert_hls_chain(client: &Client, mut root: reqwest::Url, base: &str, token: &str) {
        let get = |url| client.get(url).header(ORIGIN, "https://viewer.test");
        assert_eq!(
            get(root.clone()).send().await.unwrap().status(),
            StatusCode::UNAUTHORIZED
        );
        for (header, value) in [
            (AUTHORIZATION, format!("Bearer {token}")),
            (COOKIE, format!("kuritv_session={token}")),
        ] {
            let mut with_invalid_token = root.clone();
            with_invalid_token
                .query_pairs_mut()
                .append_pair("token", "invalid");
            let text = get(with_invalid_token)
                .header(header, value)
                .send()
                .await
                .unwrap()
                .error_for_status()
                .unwrap()
                .text()
                .await
                .unwrap();
            assert!(!text.contains("token="));
            assert!(!text.contains(token));
        }

        root.query_pairs_mut()
            .append_pair("token", token)
            .append_pair("extra", "ignored");
        let mut manifest = root;
        for level in 0..3 {
            let res = get(manifest.clone())
                .send()
                .await
                .unwrap()
                .error_for_status()
                .unwrap();
            assert_eq!(
                res.headers()[ACCESS_CONTROL_ALLOW_ORIGIN],
                "https://viewer.test"
            );
            let cache = res.headers().get(CACHE_CONTROL).cloned();
            let body = res.text().await.unwrap();
            let links: Vec<_> = body
                .lines()
                .filter_map(|line| {
                    if let Some((_, uri)) = line.split_once("URI=\"") {
                        Some(uri.trim_end_matches('"'))
                    } else {
                        (!line.starts_with('#')).then_some(line)
                    }
                })
                .map(|href| manifest.join(href).unwrap())
                .collect();
            let nested = level < 2;
            assert_eq!(links.len(), if nested { 1 } else { 3 });
            let expected = if nested {
                format!("{base}/index.m3u8")
            } else {
                base.to_owned()
            };
            for link in &links {
                assert_eq!(link.origin(), manifest.origin());
                assert_eq!(link.path(), expected);
                let params: Vec<_> = link.query_pairs().collect();
                assert_eq!(params.len(), 2);
                assert_eq!(params[0].0, "url");
                assert_eq!(params[1].0, "token");
                assert!(params[1].1 == token);
            }
            assert_eq!(cache.unwrap(), "private, no-store");
            if nested {
                manifest = links.into_iter().next().unwrap();
            } else {
                for url in links {
                    assert_eq!(
                        get(url)
                            .send()
                            .await
                            .unwrap()
                            .error_for_status()
                            .unwrap()
                            .text()
                            .await
                            .unwrap(),
                        "ok"
                    );
                }
            }
        }
    }
}
