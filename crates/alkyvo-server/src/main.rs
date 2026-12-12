use alkyvo_server::config::ServerConfig;
use alkyvo_server::{build_router, AppState};
use std::net::SocketAddr;
use tokio::net::TcpListener;
use tracing_subscriber::EnvFilter;

#[tokio::main]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    tracing_subscriber::fmt()
        .with_env_filter(
            EnvFilter::try_from_default_env()
                .unwrap_or_else(|_| EnvFilter::new("alkyvo_server=info,tower_http=info")),
        )
        .with_target(false)
        .compact()
        .init();

    let config = ServerConfig::from_env();
    let bind_addr = SocketAddr::from(([0, 0, 0, 0], config.port));

    tracing::info!(
        "Initializing alkyvo-server v{} (data_dir={}, max_workers={}, queue_capacity={})",
        env!("CARGO_PKG_VERSION"),
        config.data_dir.display(),
        config.max_workers,
        config.queue_capacity
    );

    let state = AppState::init(config)?;
    let app = build_router(state);

    let listener = TcpListener::bind(bind_addr).await?;
    tracing::info!("alkyvo-server listening on http://{}", listener.local_addr()?);

    axum::serve(listener, app)
        .with_graceful_shutdown(shutdown_signal())
        .await?;

    tracing::info!("alkyvo-server shut down cleanly");
    Ok(())
}

async fn shutdown_signal() {
    let ctrl_c = async {
        let _ = tokio::signal::ctrl_c().await;
    };

    #[cfg(unix)]
    let terminate = async {
        if let Ok(mut sigterm) =
            tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate())
        {
            sigterm.recv().await;
        }
    };

    #[cfg(not(unix))]
    let terminate = std::future::pending::<()>();

    tokio::select! {
        _ = ctrl_c => {},
        _ = terminate => {},
    }
}
