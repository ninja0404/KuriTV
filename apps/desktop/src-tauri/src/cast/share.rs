use anyhow::{bail, ensure, Context, Result};
use axum::{
    body::Body,
    extract::Request,
    http::{HeaderValue, StatusCode},
    response::IntoResponse,
    routing::get,
    serve::Listener,
    Router,
};
use futures_util::StreamExt;
use std::{
    future::IntoFuture,
    net::{IpAddr, Ipv4Addr, SocketAddr},
    path::PathBuf,
    sync::{
        atomic::{AtomicU64, Ordering},
        Arc,
    },
    time::Duration,
};
use tokio::{
    net::{TcpListener, TcpStream, UdpSocket},
    sync::watch,
    task::JoinHandle,
    time::{timeout_at, Instant},
};
use tower_http::services::ServeFile;
use url::Url;
use uuid::Uuid;

const SHARE_IDLE: Duration = Duration::from_secs(15 * 60);

struct TvListener(TcpListener, Ipv4Addr);

impl Listener for TvListener {
    type Io = TcpStream;
    type Addr = SocketAddr;

    async fn accept(&mut self) -> (TcpStream, SocketAddr) {
        loop {
            let (socket, peer) = Listener::accept(&mut self.0).await;
            if peer.ip() == self.1 {
                return (socket, peer);
            }
        }
    }

    fn local_addr(&self) -> std::io::Result<SocketAddr> {
        self.0.local_addr()
    }
}

pub(super) struct Share {
    pub(super) url: Url,
    task: JoinHandle<()>,
}

impl Share {
    pub(super) fn is_finished(&self) -> bool {
        self.task.is_finished()
    }
}

impl Drop for Share {
    fn drop(&mut self) {
        self.task.abort();
    }
}

pub(super) async fn share_file(
    path: PathBuf,
    local: Ipv4Addr,
    tv: Ipv4Addr,
    expires: Instant,
) -> Result<Share> {
    let meta = tokio::fs::symlink_metadata(&path)
        .await
        .context("找不到本地视频")?;
    ensure!(meta.is_file(), "仅可投屏本地普通视频文件");
    let extension = path
        .extension()
        .and_then(|v| v.to_str())
        .unwrap_or("")
        .to_ascii_lowercase();
    ensure!(
        matches!(extension.as_str(), "mp4" | "m4v" | "mov" | "mkv" | "webm"),
        "此文件格式暂不支持本地投屏"
    );
    let listener = TcpListener::bind((local, 0))
        .await
        .context("无法开启本地投屏端口")?;
    let route = format!("/{}/media.{extension}", Uuid::new_v4().simple());
    let url = Url::parse(&format!("http://{}{route}", listener.local_addr()?))?;
    let (lifetime, active) = watch::channel(());
    let started = Instant::now();
    let last_use = Arc::new(AtomicU64::new(0));
    let activity = Arc::clone(&last_use);
    let modified = meta.modified().ok();
    let len = meta.len();
    let app = Router::new().route(
        &route,
        get(move |req: Request| {
            let path = path.clone();
            let mut active = active.clone();
            let activity = Arc::clone(&activity);
            async move {
                if active.has_changed().is_err()
                    || !tokio::fs::symlink_metadata(&path).await.is_ok_and(|m| {
                        m.is_file() && m.len() == len && m.modified().ok() == modified
                    })
                {
                    return StatusCode::NOT_FOUND.into_response();
                }
                let Ok(file) = ServeFile::new(path).try_call(req).await else {
                    return StatusCode::NOT_FOUND.into_response();
                };
                let mut res = file.into_response();
                res.headers_mut()
                    .insert("connection", HeaderValue::from_static("close"));
                res.headers_mut().insert(
                    "transfermode.dlna.org",
                    HeaderValue::from_static("Streaming"),
                );
                res.headers_mut().insert(
                    "contentfeatures.dlna.org",
                    HeaderValue::from_static("DLNA.ORG_OP=01;DLNA.ORG_CI=0"),
                );
                // Axum connections can outlive the listener, including an in-flight range request.
                res.map(|body| {
                    let stream = body.into_data_stream().inspect(move |_| {
                        activity.fetch_max(started.elapsed().as_secs(), Ordering::Relaxed);
                    });
                    Body::from_stream(stream.take_until(async move {
                        let _ = active.changed().await;
                    }))
                })
            }
        }),
    );
    let task = tokio::spawn(async move {
        let _lifetime = lifetime;
        let serving = axum::serve(TvListener(listener, tv), app).into_future();
        tokio::pin!(serving);
        loop {
            let idle = started + Duration::from_secs(last_use.load(Ordering::Relaxed)) + SHARE_IDLE;
            let until = expires.min(idle);
            if Instant::now() >= until || timeout_at(until, &mut serving).await.is_ok() {
                break;
            }
        }
    });
    Ok(Share { url, task })
}

pub(super) async fn local_ip(tv: Ipv4Addr) -> Result<Ipv4Addr> {
    let socket = UdpSocket::bind((Ipv4Addr::UNSPECIFIED, 0)).await?;
    socket.connect((tv, 1900)).await?;
    let IpAddr::V4(ip) = socket.local_addr()?.ip() else {
        bail!("找不到投屏网卡")
    };
    ensure!(ip.is_private() && ip != tv, "请连接与电视相同的局域网");
    Ok(ip)
}
