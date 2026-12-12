pub mod config;
pub mod db;
pub mod error;
pub mod models;
pub mod orchestrator;
pub mod presets;
pub mod routes;
pub mod storage;
pub mod ws;

use crate::config::ServerConfig;
use crate::db::Database;
use crate::error::ApiError;
use crate::models::{PlatformStats, WsEvent};
use crate::orchestrator::{spawn_worker_dispatcher, JobWorkItem};
use axum::extract::DefaultBodyLimit;
use axum::http::header::{HeaderName, HeaderValue};
use axum::routing::{get, post};
use axum::Router;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Arc;
use std::time::Instant;
use tokio::sync::{broadcast, mpsc, Semaphore};
use tower::ServiceBuilder;
use tower_http::cors::{Any, CorsLayer};
use tower_http::set_header::SetResponseHeaderLayer;
use tower_http::trace::TraceLayer;

/// Shared application state cloned across Axum HTTP handlers, WebSocket streams, and worker tasks.
#[derive(Clone)]
pub struct AppState {
    pub config: Arc<ServerConfig>,
    pub db: Arc<Database>,
    pub started_at: Instant,
    pub job_tx: mpsc::Sender<JobWorkItem>,
    pub ws_tx: broadcast::Sender<WsEvent>,
    pub worker_semaphore: Arc<Semaphore>,
    pub active_workers: Arc<AtomicUsize>,
    pub queued_jobs: Arc<AtomicUsize>,
}

impl AppState {
    /// Initializes storage directories, SQLite WAL persistence, official workflow presets,
    /// WebSocket broadcast bus, and the bounded background Cloud Rust worker pool.
    pub fn init(config: ServerConfig) -> Result<Self, ApiError> {
        config.ensure_directories()?;
        let db = Database::open(&config.db_path())?;

        let (job_tx, job_rx) = mpsc::channel::<JobWorkItem>(config.queue_capacity.max(1));
        let (ws_tx, _) = broadcast::channel::<WsEvent>(512);
        let worker_semaphore = Arc::new(Semaphore::new(config.max_workers.max(1)));

        let state = Self {
            config: Arc::new(config),
            db: Arc::new(db),
            started_at: Instant::now(),
            job_tx,
            ws_tx,
            worker_semaphore,
            active_workers: Arc::new(AtomicUsize::new(0)),
            queued_jobs: Arc::new(AtomicUsize::new(0)),
        };

        spawn_worker_dispatcher(state.clone(), job_rx);
        Ok(state)
    }

    pub fn broadcast_ws(&self, event: WsEvent) {
        let _ = self.ws_tx.send(event);
    }

    pub fn current_platform_stats(&self) -> Result<PlatformStats, ApiError> {
        self.db.get_platform_stats(
            self.active_workers.load(Ordering::Relaxed),
            self.config.max_workers,
            self.queued_jobs.load(Ordering::Relaxed),
        )
    }
}

/// Constructs the production Axum `Router` with mandatory `COEP: credentialless` compatibility
/// (`Cross-Origin-Resource-Policy: cross-origin`), permissive CORS, and 512 MB streaming upload budget.
pub fn build_router(state: AppState) -> Router {
    let cors = CorsLayer::new()
        .allow_origin(Any)
        .allow_methods(Any)
        .allow_headers(Any)
        .expose_headers([
            HeaderName::from_static("content-disposition"),
            HeaderName::from_static("content-length"),
            HeaderName::from_static("etag"),
            HeaderName::from_static("cross-origin-resource-policy"),
        ]);

    let corp = SetResponseHeaderLayer::overriding(
        HeaderName::from_static("cross-origin-resource-policy"),
        HeaderValue::from_static("cross-origin"),
    );

    let api_v1 = Router::new()
        .route("/health", get(routes::get_health))
        .route(
            "/files",
            post(routes::upload_file_handler).get(routes::list_files_handler),
        )
        .route("/files/:id/download", get(routes::download_file_handler))
        .route("/dag/plan", post(routes::plan_dag_handler))
        .route(
            "/jobs",
            post(routes::create_job_handler).get(routes::list_jobs_handler),
        )
        .route("/jobs/:id", get(routes::get_job_handler))
        .route(
            "/workflows",
            get(routes::list_workflows_handler).post(routes::save_workflow_handler),
        )
        .route(
            "/workflows/:id",
            get(routes::get_workflow_handler).delete(routes::delete_workflow_handler),
        )
        .route("/stats", get(routes::get_stats_handler))
        .route("/stats/telemetry", post(routes::record_telemetry_handler))
        .route("/ws", get(ws::ws_telemetry_handler));

    Router::new()
        .nest("/api/v1", api_v1)
        .fallback(|| async { ApiError::NotFound("Requested API route not found".to_string()) })
        .layer(DefaultBodyLimit::max(storage::MAX_UPLOAD_BYTES as usize))
        .layer(
            ServiceBuilder::new()
                .layer(TraceLayer::new_for_http())
                .layer(corp)
                .layer(cors),
        )
        .with_state(state)
}
