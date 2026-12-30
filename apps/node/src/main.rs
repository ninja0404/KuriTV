mod auth;
mod config;
mod server;

use anyhow::Result;
use config::NodeConfig;
use std::net::SocketAddr;
use tokio::net::TcpListener;
use tracing_subscriber::{layer::SubscriberExt, util::SubscriberInitExt, EnvFilter};

#[tokio::main]
async fn main() -> Result<()> {
    let filter = EnvFilter::try_from_default_env()
        .unwrap_or_else(|_| EnvFilter::new("kuritv_node=info,kuritv_router=info,tower_http=info"));
    tracing_subscriber::registry()
        .with(filter)
        .with(tracing_subscriber::fmt::layer())
        .init();

    let cfg = NodeConfig::parse();
    let app = server::build_app(&cfg)?;
    let listener = TcpListener::bind(&cfg.bind).await?;
    let local = listener.local_addr()?;
    tracing::info!(
        node_name = %cfg.node_name,
        address = %format!("http://{local}"),
        proxy = cfg.enable_proxy,
        auth = cfg.password.is_some(),
        cache = cfg.enable_cache,
        trust_proxy = cfg.trust_proxy,
        rate_limit_per_min = cfg.rate_limit_per_min,
        "KuriTV Node listening"
    );
    axum::serve(
        listener,
        app.into_make_service_with_connect_info::<SocketAddr>(),
    )
    .with_graceful_shutdown(shutdown_signal())
    .await?;
    Ok(())
}

async fn shutdown_signal() {
    let ctrl_c = async {
        let _ = tokio::signal::ctrl_c().await;
    };
    #[cfg(unix)]
    let terminate = async {
        if let Ok(mut sig) =
            tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate())
        {
            sig.recv().await;
        }
    };
    #[cfg(not(unix))]
    let terminate = std::future::pending::<()>();
    tokio::select! {
        _ = ctrl_c => {},
        _ = terminate => {},
    }
}
