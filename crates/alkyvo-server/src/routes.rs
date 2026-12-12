use crate::config::probe_local_llm_available;
use crate::error::ApiError;
use crate::models::{
    DagPlanRequest, HealthResponse, JobRecord, ListQuery, LocalTelemetryRequest, PlatformStats,
    StoredFileRecord, SubmitJobRequest, WorkflowRecord, WsEvent,
};
use crate::orchestrator::submit_job;
use crate::storage::{ingest_multipart_upload, sanitize_disposition_filename};
use crate::AppState;
use alkyvo_core::{DagEngine, DagGraph, ExecutionPlan};
use axum::body::Body;
use axum::extract::{Multipart, Path, Query, State};
use axum::http::{header, HeaderValue, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::Json;
use serde_json::{json, Value};
use std::sync::atomic::Ordering;
use tokio_util::io::ReaderStream;

/// `GET /api/v1/health`
pub async fn get_health(State(state): State<AppState>) -> Json<HealthResponse> {
    let local_llm_available = probe_local_llm_available(&state.config.ollama_url).await;
    Json(HealthResponse {
        status: "ok".to_string(),
        version: env!("CARGO_PKG_VERSION").to_string(),
        uptime_secs: state.started_at.elapsed().as_secs(),
        sqlite_wal: state.db.is_wal_enabled(),
        max_workers: state.config.max_workers,
        active_workers: state.active_workers.load(Ordering::Relaxed),
        queue_capacity: state.config.queue_capacity,
        queued_jobs: state.queued_jobs.load(Ordering::Relaxed),
        local_llm_available,
    })
}

/// `POST /api/v1/files` — Streaming O(1)-RAM multipart upload + BLAKE3 deduplication.
pub async fn upload_file_handler(
    State(state): State<AppState>,
    multipart: Multipart,
) -> Result<(StatusCode, Json<StoredFileRecord>), ApiError> {
    let stored = ingest_multipart_upload(&state, multipart).await?;
    Ok((StatusCode::CREATED, Json(stored)))
}

/// `GET /api/v1/files`
pub async fn list_files_handler(
    State(state): State<AppState>,
    Query(query): Query<ListQuery>,
) -> Result<Json<Vec<StoredFileRecord>>, ApiError> {
    let limit = query.limit.unwrap_or(100);
    let files = state.db.list_files(limit)?;
    Ok(Json(files))
}

/// `GET /api/v1/files/:id/download` — Zero-copy streaming file download via `ReaderStream`.
pub async fn download_file_handler(
    State(state): State<AppState>,
    Path(file_id): Path<String>,
) -> Result<Response, ApiError> {
    let row = state
        .db
        .get_file_row(&file_id)?
        .ok_or_else(|| ApiError::NotFound(format!("File '{}' not found", file_id)))?;

    let file = tokio::fs::File::open(&row.blob_path).await.map_err(|_| {
        ApiError::NotFound(format!(
            "Stored binary blob for file '{}' is missing on disk",
            file_id
        ))
    })?;

    let stream = ReaderStream::with_capacity(file, 64 * 1024);
    let body = Body::from_stream(stream);

    let safe_name = sanitize_disposition_filename(&row.original_name);
    let content_disposition = format!("inline; filename=\"{}\"", safe_name);
    let etag = format!("\"{}\"", row.blake3_hash);

    let mut response = Response::new(body);
    *response.status_mut() = StatusCode::OK;

    let headers = response.headers_mut();
    if let Ok(ct) = HeaderValue::from_str(&row.mime_type) {
        headers.insert(header::CONTENT_TYPE, ct);
    } else {
        headers.insert(
            header::CONTENT_TYPE,
            HeaderValue::from_static("application/octet-stream"),
        );
    }
    if let Ok(cl) = HeaderValue::from_str(&row.size_bytes.to_string()) {
        headers.insert(header::CONTENT_LENGTH, cl);
    }
    if let Ok(cd) = HeaderValue::from_str(&content_disposition) {
        headers.insert(header::CONTENT_DISPOSITION, cd);
    }
    if let Ok(et) = HeaderValue::from_str(&etag) {
        headers.insert(header::ETAG, et);
    }

    Ok(response)
}

/// `POST /api/v1/dag/plan`
pub async fn plan_dag_handler(
    Json(req): Json<DagPlanRequest>,
) -> Result<Json<ExecutionPlan>, ApiError> {
    let input_hash = req
        .input_hash
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("0000000000000000000000000000000000000000000000000000000000000000");

    let plan = DagEngine::validate_and_plan(&req.dag, &req.hardware, input_hash)?;
    Ok(Json(plan))
}

/// `POST /api/v1/jobs`
pub async fn create_job_handler(
    State(state): State<AppState>,
    Json(req): Json<SubmitJobRequest>,
) -> Result<impl IntoResponse, ApiError> {
    let (status, record) = submit_job(&state, req).await?;
    Ok((status, Json(record)))
}

/// `GET /api/v1/jobs`
pub async fn list_jobs_handler(
    State(state): State<AppState>,
    Query(query): Query<ListQuery>,
) -> Result<Json<Vec<JobRecord>>, ApiError> {
    let limit = query.limit.unwrap_or(50);
    let jobs = state.db.list_jobs(limit)?;
    Ok(Json(jobs))
}

/// `GET /api/v1/jobs/:id`
pub async fn get_job_handler(
    State(state): State<AppState>,
    Path(job_id): Path<String>,
) -> Result<Json<JobRecord>, ApiError> {
    let job = state
        .db
        .get_job(&job_id)?
        .ok_or_else(|| ApiError::NotFound(format!("Job '{}' not found", job_id)))?;
    Ok(Json(job))
}

/// `GET /api/v1/workflows`
pub async fn list_workflows_handler(
    State(state): State<AppState>,
) -> Result<Json<Vec<WorkflowRecord>>, ApiError> {
    let workflows = state.db.list_workflows()?;
    Ok(Json(workflows))
}

/// `GET /api/v1/workflows/:id`
pub async fn get_workflow_handler(
    State(state): State<AppState>,
    Path(workflow_id): Path<String>,
) -> Result<Json<WorkflowRecord>, ApiError> {
    let wf = state
        .db
        .get_workflow(&workflow_id)?
        .ok_or_else(|| ApiError::NotFound(format!("Workflow '{}' not found", workflow_id)))?;
    Ok(Json(wf))
}

/// `POST /api/v1/workflows` — Accepts either a direct `DagGraph` JSON object or `{ "dag": DagGraph }`.
pub async fn save_workflow_handler(
    State(state): State<AppState>,
    Json(payload): Json<Value>,
) -> Result<(StatusCode, Json<WorkflowRecord>), ApiError> {
    let dag: DagGraph = if payload.get("nodes").is_some() {
        serde_json::from_value(payload)
            .map_err(|e| ApiError::BadRequest(format!("Invalid DagGraph payload: {}", e)))?
    } else if let Some(inner) = payload.get("dag") {
        serde_json::from_value(inner.clone())
            .map_err(|e| ApiError::BadRequest(format!("Invalid nested dag payload: {}", e)))?
    } else {
        return Err(ApiError::BadRequest(
            "Expected DagGraph JSON payload with 'nodes' array".to_string(),
        ));
    };

    // Validate topology prior to saving so corrupt graphs never enter persistence
    let _ = DagEngine::validate_and_plan(
        &dag,
        &Default::default(),
        "0000000000000000000000000000000000000000000000000000000000000000",
    )?;

    let saved = state.db.upsert_workflow(dag)?;
    Ok((StatusCode::CREATED, Json(saved)))
}

/// `DELETE /api/v1/workflows/:id`
pub async fn delete_workflow_handler(
    State(state): State<AppState>,
    Path(workflow_id): Path<String>,
) -> Result<Json<Value>, ApiError> {
    let deleted = state.db.delete_workflow(&workflow_id)?;
    if !deleted {
        return Err(ApiError::NotFound(format!(
            "Workflow '{}' not found",
            workflow_id
        )));
    }
    Ok(Json(json!({
        "deleted": true,
        "id": workflow_id,
    })))
}

/// `GET /api/v1/stats`
pub async fn get_stats_handler(
    State(state): State<AppState>,
) -> Result<Json<PlatformStats>, ApiError> {
    let stats = state.current_platform_stats()?;
    Ok(Json(stats))
}

/// `POST /api/v1/stats/telemetry`
pub async fn record_telemetry_handler(
    State(state): State<AppState>,
    Json(req): Json<LocalTelemetryRequest>,
) -> Result<Json<PlatformStats>, ApiError> {
    state.db.record_local_telemetry(&req)?;
    let stats = state.current_platform_stats()?;
    state.broadcast_ws(WsEvent::StatsUpdated(stats.clone()));
    Ok(Json(stats))
}
