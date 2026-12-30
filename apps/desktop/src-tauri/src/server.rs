use crate::download::{Action, Downloads};
use anyhow::{Context, Result};
use axum::{
    extract::{Path, Request, State},
    http::{header::*, HeaderValue, StatusCode},
    middleware::{self, Next},
    response::{IntoResponse, Response},
    routing::get,
    Json, Router,
};
use futures_util::{
    future::{BoxFuture, Shared},
    FutureExt,
};
use kuritv_domain::{NodeCapabilities, NodeInfo};
use kuritv_net as net;
use kuritv_router::{build_router, reply, CoreRouterState};
use reqwest::Client;
use std::{path::PathBuf, sync::Arc};
use tokio::net::TcpListener;
use uuid::Uuid;

type DownloadRecovery = Shared<BoxFuture<'static, Result<Arc<Downloads>, String>>>;

#[derive(Clone)]
pub struct Server {
    pub endpoint: String,
    pub downloads_dir: PathBuf,
    recovery: DownloadRecovery,
    pub compat: crate::compat::Compatibility,
    core: CoreRouterState,
}

impl Server {
    pub async fn downloads(&self) -> Result<Arc<Downloads>> {
        self.recovery.clone().await.map_err(anyhow::Error::msg)
    }

    pub fn clear_cache(&self) {
        self.core.clear_cache();
    }

    pub async fn start(data: PathBuf, dir: PathBuf) -> Result<Self> {
        Self::with_client(data, dir, net::client()?).await
    }

    async fn with_client(data: PathBuf, dir: PathBuf, client: Client) -> Result<Self> {
        let downloads_dir = dir.clone();
        let download_client = client.clone();
        let recovery =
            tokio::task::spawn_blocking(move || Downloads::new(&data, dir, download_client))
                .map(|task| {
                    task.map_err(anyhow::Error::from)
                        .and_then(|result| result)
                        .map_err(|e| format!("恢复下载记录失败：{e}"))
                })
                .boxed()
                .shared();
        let listener = TcpListener::bind(("127.0.0.1", 0)).await?;
        let prefix = format!("/{}", Uuid::new_v4().simple());
        let endpoint = format!("http://{}{prefix}", listener.local_addr()?);
        let node_info = NodeInfo {
            name: "KuriTV Desktop".into(),
            version: env!("CARGO_PKG_VERSION").into(),
            mode: "desktop".into(),
            auth_required: false,
            capabilities: NodeCapabilities {
                proxy: true,
                stream_search: true,
                downloads: true,
                sync: false,
            },
        };
        let core_state = CoreRouterState::new(client, format!("{endpoint}/media"), node_info, true);
        let state = Self {
            endpoint: endpoint.clone(),
            downloads_dir,
            recovery,
            compat: Default::default(),
            core: core_state.clone(),
        };
        let desktop_routes =
            Router::new()
                .route(
                    "/downloads",
                    get(|State(s): State<Self>| async move {
                        reply(s.downloads().await.map(|d| d.list()))
                    })
                    .post(
                        |State(s): State<Self>, Json(a): Json<Action>| async move {
                            let downloads = s.downloads().await;
                            let res = tokio::task::spawn_blocking(move || {
                                let downloads = downloads?;
                                downloads.action(a)?;
                                Ok(downloads.list())
                            })
                            .await
                            .map_err(anyhow::Error::from)
                            .and_then(|inner| inner);
                            reply(res)
                        },
                    ),
                )
                .route("/local/{id}/{file}", get(local))
                .route("/compat/{token}/{file}", get(crate::compat::serve))
                .with_state(state.clone());
        let api = build_router(core_state).merge(desktop_routes);
        let app = Router::new()
            .nest(&prefix, api)
            .layer(middleware::from_fn(cors));
        tokio::spawn(async move {
            if let Err(e) = axum::serve(listener, app).await {
                eprintln!("本机媒体服务中止：{e}");
            }
        });
        Ok(state)
    }
}

async fn cors(req: Request, next: Next) -> Response {
    let origin = req.headers().get(ORIGIN).cloned();
    if let Some(value) = &origin {
        let host = value.to_str().unwrap_or("");
        if !(matches!(
            host,
            "tauri://localhost" | "http://tauri.localhost" | "https://tauri.localhost"
        ) || (cfg!(debug_assertions)
            && matches!(host, "http://localhost:1420" | "http://127.0.0.1:1420")))
        {
            return StatusCode::FORBIDDEN.into_response();
        }
    }
    let mut response = if req.method() == axum::http::Method::OPTIONS {
        StatusCode::NO_CONTENT.into_response()
    } else {
        next.run(req).await
    };
    let h = response.headers_mut();
    if let Some(value) = origin {
        h.insert(ACCESS_CONTROL_ALLOW_ORIGIN, value);
    }
    h.insert(
        ACCESS_CONTROL_ALLOW_METHODS,
        HeaderValue::from_static("GET, POST, HEAD, OPTIONS"),
    );
    h.insert(
        ACCESS_CONTROL_ALLOW_HEADERS,
        HeaderValue::from_static("Content-Type, Range, If-Range"),
    );
    h.insert(
        ACCESS_CONTROL_EXPOSE_HEADERS,
        HeaderValue::from_static(
            "Content-Length, Content-Range, Accept-Ranges, ETag, Last-Modified, Retry-After",
        ),
    );
    h.insert(
        CONTENT_SECURITY_POLICY,
        HeaderValue::from_static("default-src 'none'; sandbox"),
    );
    h.insert(X_CONTENT_TYPE_OPTIONS, HeaderValue::from_static("nosniff"));
    h.insert(REFERRER_POLICY, HeaderValue::from_static("no-referrer"));
    if h.get(CONTENT_TYPE)
        .is_some_and(|t| t.as_bytes().starts_with(b"image/"))
    {
        h.insert(
            CACHE_CONTROL,
            HeaderValue::from_static("private, max-age=1800"),
        );
    } else {
        h.insert(CACHE_CONTROL, HeaderValue::from_static("no-store"));
    }
    response
}

async fn local(
    State(s): State<Server>,
    Path((id, file)): Path<(String, String)>,
    req: Request,
) -> Response {
    let Ok(path) = s.downloads().await.and_then(|d| d.path(&id, &file)) else {
        return StatusCode::NOT_FOUND.into_response();
    };
    if !tokio::fs::symlink_metadata(&path)
        .await
        .is_ok_and(|m| m.is_file())
    {
        return StatusCode::NOT_FOUND.into_response();
    }
    let hls_type = match path.extension().and_then(|ext| ext.to_str()) {
        Some("m3u8") => Some("application/vnd.apple.mpegurl"),
        Some("ts") => Some("video/mp2t"),
        _ => None,
    };
    match tower_http::services::ServeFile::new(path)
        .try_call(req)
        .await
    {
        Ok(mut res) => {
            if let Some(mime) = hls_type.filter(|_| res.status().is_success()) {
                res.headers_mut()
                    .insert(CONTENT_TYPE, HeaderValue::from_static(mime));
            }
            res.into_response()
        }
        Err(_) => StatusCode::NOT_FOUND.into_response(),
    }
}

#[tauri::command]
pub fn endpoint(state: tauri::State<Server>) -> String {
    state.endpoint.clone()
}

#[tauri::command]
pub async fn open_folder(state: tauri::State<'_, Server>) -> Result<(), String> {
    let dir = &state.downloads_dir;
    tokio::fs::create_dir_all(dir)
        .await
        .map_err(|e| e.to_string())?;
    open::that(dir).map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn choose_files(
    state: tauri::State<'_, Server>,
) -> Result<Vec<(String, String)>, String> {
    let files = rfd::AsyncFileDialog::new()
        .add_filter(
            "视频",
            &[
                "mp4", "m4v", "mov", "webm", "mkv", "avi", "m2ts", "mts", "ts", "flv", "f4v", "rm",
                "rmvb", "wmv", "asf", "mpg", "mpeg", "m2v", "vob", "ogv", "3gp", "3g2", "divx",
                "mxf", "dv", "h264", "hevc", "h265", "mjpeg", "mjpg", "ogm", "nut",
            ],
        )
        .add_filter("所有文件", &["*"])
        .pick_files()
        .await;
    let files = files.unwrap_or_default();
    let downloads = state.downloads().await.map_err(|e| e.to_string())?;
    files
        .iter()
        .map(|f| {
            downloads
                .register(f.path())
                .map(|id| (id, f.file_name()))
                .map_err(|e| e.to_string())
        })
        .collect()
}

#[tauri::command]
pub async fn save_frame(request: tauri::ipc::Request<'_>) -> Result<bool, String> {
    let tauri::ipc::InvokeBody::Raw(bytes) = request.body() else {
        return Err("截图数据无效".into());
    };
    if !bytes.starts_with(b"\x89PNG\r\n\x1a\n") || bytes.len() > 60 * 1024 * 1024 {
        return Err("截图不是有效 PNG 或图片过大".into());
    }
    let Some(file) = rfd::AsyncFileDialog::new()
        .set_file_name("KuriTV.png")
        .add_filter("PNG", &["png"])
        .save_file()
        .await
    else {
        return Ok(false);
    };
    if !file
        .path()
        .extension()
        .is_some_and(|s| s.eq_ignore_ascii_case("png"))
    {
        return Err("请保存为 .png 文件".into());
    }
    file.write(bytes)
        .await
        .context("写入截图失败")
        .map_err(|e| e.to_string())?;
    Ok(true)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn node_starts_while_download_recovery_is_pending() {
        let runtime = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .max_blocking_threads(1)
            .build()
            .unwrap();
        runtime.block_on(async {
            let temp = tempfile::tempdir().unwrap();
            let (release, gate) = std::sync::mpsc::channel();
            let blocker = tokio::task::spawn_blocking(move || gate.recv().unwrap());
            let server = tokio::time::timeout(
                std::time::Duration::from_secs(3),
                Server::start(temp.path().into(), temp.path().join("media")),
            )
            .await
            .unwrap()
            .unwrap();
            assert!(server.downloads().now_or_never().is_none());
            assert!(!server.endpoint.is_empty());
            release.send(()).unwrap();
            blocker.await.unwrap();
            let (a, b) = tokio::join!(server.downloads(), server.downloads());
            assert!(Arc::ptr_eq(&a.unwrap(), &b.unwrap()));
        });
    }

    #[tokio::test]
    async fn failed_recovery_is_visible_without_blocking_the_node() {
        let temp = tempfile::tempdir().unwrap();
        let data = temp.path().join("invalid");
        std::fs::write(&data, "not a directory").unwrap();
        let server = Server::start(data, temp.path().join("media"))
            .await
            .unwrap();
        let client = Client::builder().no_proxy().build().unwrap();
        let node = client
            .get(format!("{}/node", server.endpoint))
            .send()
            .await
            .unwrap();
        assert!(node.status().is_success());
        let url = format!("{}/downloads", server.endpoint);
        for request in [
            client.get(&url),
            client
                .post(&url)
                .header(CONTENT_TYPE, "application/json")
                .body(r#"{"action":"concurrency","limit":2}"#),
        ] {
            let response = request.send().await.unwrap();
            assert_eq!(response.status(), StatusCode::BAD_GATEWAY);
            assert!(response.text().await.unwrap().contains("恢复下载记录失败"));
        }
    }

    #[tokio::test]
    async fn chart_route_rejects_unknown_kinds_and_overrides() {
        let temp = tempfile::tempdir().unwrap();
        let server = Server::start(temp.path().into(), temp.path().join("media"))
            .await
            .unwrap();
        let client = Client::builder().no_proxy().build().unwrap();
        for path in ["other", "tv?url=http://localhost", "movie?tag=other"] {
            let res = client
                .get(format!("{}/charts/{path}", server.endpoint))
                .send()
                .await
                .unwrap();
            assert_eq!(res.status(), StatusCode::BAD_REQUEST);
        }
    }

    #[tokio::test]
    #[ignore = "Network smoke with public chart metadata only"]
    async fn real_charts_smoke() {
        let temp = tempfile::tempdir().unwrap();
        let server = Server::start(temp.path().into(), temp.path().join("media"))
            .await
            .unwrap();
        let client = Client::builder().no_proxy().build().unwrap();
        for kind in ["tv", "movie"] {
            let res = client
                .get(format!("{}/charts/{kind}", server.endpoint))
                .send()
                .await
                .unwrap();
            let status = res.status();
            let text = res.text().await.unwrap();
            assert_eq!(status, StatusCode::OK, "{kind}: {text}");
            let rows: Vec<serde_json::Value> = serde_json::from_str(&text).unwrap();
            println!("{kind}: {} rated subjects", rows.len());
            assert!((1..=30).contains(&rows.len()));
            for row in rows {
                assert_eq!(row.as_object().unwrap().len(), 3);
                assert!(row["id"].as_str().unwrap().parse::<u64>().unwrap() > 0);
                assert!(!row["title"].as_str().unwrap().is_empty());
                assert!(row["rate"]
                    .as_f64()
                    .is_some_and(|rate| rate > 0.0 && rate <= 10.0));
            }
        }
    }

    #[tokio::test]
    async fn forwards_ranges_and_rewrites_after_redirect() {
        use axum::http::HeaderMap;
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let upstream = Router::new()
            .route(
                "/master",
                get(|| async { axum::response::Redirect::temporary("/actual/stream.m3u8") }),
            )
            .route(
                "/actual/stream.m3u8",
                get(|| async { "#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=4\n../sub.m3u8?k=1" }),
            )
            .route(
                "/sub.m3u8",
                get(|| async { "#EXTM3U\n#EXTINF:4,\nclip.ts?k=2" }),
            )
            .route(
                "/file.mp4",
                get(|headers: HeaderMap| async move {
                    if headers.get(RANGE).is_some_and(|v| v == "bytes=2-4")
                        && headers.get(IF_RANGE).is_some_and(|v| v == "\"1\"")
                    {
                        (
                            StatusCode::PARTIAL_CONTENT,
                            [(CONTENT_RANGE, "bytes 2-4/5"), (ETAG, "\"1\"")],
                            "234",
                        )
                            .into_response()
                    } else {
                        (
                            StatusCode::RANGE_NOT_SATISFIABLE,
                            [(CONTENT_RANGE, "bytes */5")],
                            "do not forward this body",
                        )
                            .into_response()
                    }
                }),
            )
            .route(
                "/slow",
                get(|| async {
                    std::future::pending::<()>().await;
                }),
            )
            .route(
                "/busy",
                get(|| async {
                    (
                        StatusCode::TOO_MANY_REQUESTS,
                        [(RETRY_AFTER, "15")],
                        "remote body",
                    )
                }),
            );
        let task = tokio::spawn(async move { axum::serve(listener, upstream).await.unwrap() });
        let client = Client::builder()
            .no_proxy()
            .read_timeout(std::time::Duration::from_secs(1))
            .resolve("media.test", addr)
            .build()
            .unwrap();
        let temp = tempfile::tempdir().unwrap();
        let s = Server::with_client(temp.path().into(), temp.path().join("media"), client)
            .await
            .unwrap();
        let link = |path: &str| {
            format!(
                "{}/media?url=http://media.test:{}{}",
                s.endpoint,
                addr.port(),
                path
            )
        };
        let caller = Client::builder().no_proxy().build().unwrap();
        let head = caller
            .head(link("/actual/stream.m3u8"))
            .send()
            .await
            .unwrap();
        assert_eq!(head.status(), 200);
        assert_eq!(
            head.headers()[CONTENT_TYPE],
            "application/vnd.apple.mpegurl"
        );
        let manifest = caller
            .get(link("/master"))
            .send()
            .await
            .unwrap()
            .text()
            .await
            .unwrap();
        let child = manifest.lines().last().unwrap();
        assert!(child.starts_with(&format!("{}/media/index.m3u8?url=", s.endpoint)));
        assert!(child.ends_with("sub.m3u8%3Fk%3D1"));
        let sub = caller
            .get(child)
            .send()
            .await
            .unwrap()
            .error_for_status()
            .unwrap()
            .text()
            .await
            .unwrap();
        let segment = sub.lines().last().unwrap();
        assert!(segment.starts_with(&format!("{}/media?url=", s.endpoint)));
        assert!(segment.ends_with("clip.ts%3Fk%3D2"));
        let range = caller
            .get(link("/file.mp4"))
            .header(RANGE, "bytes=2-4")
            .header(IF_RANGE, "\"1\"")
            .send()
            .await
            .unwrap();
        assert_eq!(range.status(), 206);
        assert_eq!(range.headers()[ETAG], "\"1\"");
        assert_eq!(range.text().await.unwrap(), "234");
        let invalid = caller
            .get(link("/file.mp4"))
            .header(RANGE, "bytes=99-")
            .send()
            .await
            .unwrap();
        assert_eq!(invalid.status(), 416);
        assert_eq!(invalid.headers()[CONTENT_RANGE], "bytes */5");
        assert!(!invalid.text().await.unwrap().contains("do not forward"));
        let busy = caller.get(link("/busy")).send().await.unwrap();
        assert_eq!(busy.status(), 429);
        assert_eq!(busy.headers()[RETRY_AFTER], "15");
        assert!(!busy.text().await.unwrap().contains("remote body"));
        let timeout = caller.get(link("/slow")).send().await.unwrap();
        assert_eq!(timeout.status(), 504);
        assert_eq!(timeout.text().await.unwrap(), "连接片源超时");
        task.abort();
    }

    #[tokio::test]
    async fn authorized_local_range_only() {
        let temp = tempfile::tempdir().unwrap();
        let s = Server::start(temp.path().into(), temp.path().join("media"))
            .await
            .unwrap();
        for (filename, mime) in [
            ("index.m3u8", "application/vnd.apple.mpegurl"),
            ("00001.ts", "video/mp2t"),
        ] {
            let path = temp.path().join(filename);
            std::fs::write(&path, b"test").unwrap();
            let id = s.downloads().await.unwrap().register(&path).unwrap();
            let res = Client::builder()
                .no_proxy()
                .build()
                .unwrap()
                .head(format!("{}/local/{id}/media", s.endpoint))
                .send()
                .await
                .unwrap();
            assert_eq!(res.headers()[CONTENT_TYPE], mime);
        }
        let path = temp.path().join("demo.mp4");
        std::fs::write(&path, b"0123456789").unwrap();
        let id = s.downloads().await.unwrap().register(&path).unwrap();
        let url = format!("{}/local/{id}/media", s.endpoint);
        let r = Client::new()
            .get(&url)
            .header(RANGE, "bytes=2-5")
            .send()
            .await
            .unwrap();
        assert_eq!(r.status(), 206);
        assert_eq!(r.text().await.unwrap(), "2345");
        assert_eq!(
            Client::new()
                .get(&url)
                .header(ORIGIN, "https://other.invalid")
                .send()
                .await
                .unwrap()
                .status(),
            403
        );
        assert_eq!(
            Client::new()
                .get(url.replace(&id, "unregistered"))
                .send()
                .await
                .unwrap()
                .status(),
            404
        );
    }

    #[tokio::test]
    #[ignore = "Needs Chrome and the Vite server"]
    async fn browser() {
        let temp = tempfile::tempdir().unwrap();
        let s = Server::start(temp.path().into(), temp.path().join("media"))
            .await
            .unwrap();
        let result = tokio::task::spawn_blocking(move || {
            std::process::Command::new("node")
                .arg("tests/browser.mjs")
                .current_dir("../../..")
                .env("KURITV_TEST_ENDPOINT", s.endpoint)
                .status()
        })
        .await
        .unwrap()
        .unwrap();
        assert!(result.success());
    }
}
