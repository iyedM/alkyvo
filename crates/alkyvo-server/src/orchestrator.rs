use crate::db::now_iso_utc;
use crate::error::ApiError;
use crate::models::{DbFileRow, JobArtifact, JobRecord, JobStatus, SubmitJobRequest, WsEvent};
use crate::storage::persist_generated_artifact;
use crate::AppState;
use alkyvo_core::{
    blake3_hash_bytes, compose_alpha_mask, compute_node_cache_key_value, decode_wav_to_mono_f32,
    detect_speech_segments_vad, estimate_foreground_alpha_mask, extract_structured_document,
    extract_text_from_pdf_bytes, format_subtitles, inspect_image_dimensions, process_image_bytes,
    summarize_transcript, AlphaComposeOptions, ClientHardwareProfile, CoreError, CropRect,
    DagEngine, DagGraph, ExecutionPlan, ExecutionTarget, ImageDimensions, ImageTransformParams,
    NodeKind, RoutingPolicy, StructuredDocumentResult, SubtitleSegment, TranscriptSummaryResult,
    WavMetadata,
};
use axum::http::StatusCode;
use serde_json::{json, Value};
use std::collections::HashMap;
use std::path::Path;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};
use tokio::sync::{mpsc, OwnedSemaphorePermit};
use uuid::Uuid;

/// Queued asynchronous Cloud Rust work item dispatched to the bounded worker pool.
pub struct JobWorkItem {
    pub job_id: String,
    pub cache_key: String,
    pub dag: DagGraph,
    pub plan: ExecutionPlan,
    pub input_file: Option<DbFileRow>,
    pub input_text: Option<String>,
    pub extra_params: Value,
}

struct ActiveWorkerGuard {
    _permit: OwnedSemaphorePermit,
    active_counter: Arc<AtomicUsize>,
}

impl Drop for ActiveWorkerGuard {
    fn drop(&mut self) {
        self.active_counter.fetch_sub(1, Ordering::SeqCst);
    }
}

/// Typed intermediate execution state passed across topological DAG nodes on a Cloud Rust worker.
struct PipelineContext {
    input_bytes: Arc<Vec<u8>>,
    input_stem: String,
    input_text_override: Option<String>,
    extra_params: Value,
    preferred_image_format: String,

    // Image state
    has_image_nodes: bool,
    current_image_bytes: Option<Vec<u8>>,
    original_dims: Option<ImageDimensions>,
    output_dims: Option<ImageDimensions>,
    alpha_mask: Option<(Vec<u8>, u32, u32)>,
    alpha_feather_radius: u32,
    alpha_applied: bool,
    encoded_image_format: Option<String>,

    // Audio state
    has_audio_nodes: bool,
    pcm_samples: Option<Arc<Vec<f32>>>,
    pcm_sample_rate: u32,
    wav_meta: Option<WavMetadata>,
    segments: Option<Vec<SubtitleSegment>>,
    subtitle_offset_ms: i64,
    subtitle_max_chars: usize,
    srt_text: Option<String>,
    vtt_text: Option<String>,
    transcript_summary: Option<TranscriptSummaryResult>,

    // Document / OCR state
    has_doc_nodes: bool,
    extracted_text: Option<String>,
    page_count: usize,
    structured_doc: Option<StructuredDocumentResult>,
}

/// Validates a submitted workflow DAG, checks the deterministic `BLAKE3` SQLite artifact cache,
/// or enqueues the job onto the bounded `mpsc` backpressure queue (`429` when full).
pub async fn submit_job(
    state: &AppState,
    req: SubmitJobRequest,
) -> Result<(StatusCode, JobRecord), ApiError> {
    let input_file = match req
        .file_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        Some(fid) => Some(
            state
                .db
                .get_file_row(fid)?
                .ok_or_else(|| ApiError::NotFound(format!("Input file '{}' not found", fid)))?,
        ),
        None => None,
    };

    let clean_input_text = req
        .input_text
        .as_ref()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty());

    if input_file.is_none() && clean_input_text.is_none() {
        return Err(ApiError::BadRequest(
            "Either 'file_id' or non-empty 'input_text' is required to submit a job".to_string(),
        ));
    }

    let input_size_bytes = input_file
        .as_ref()
        .map(|f| f.size_bytes)
        .unwrap_or_else(|| clean_input_text.as_ref().map(|t| t.len() as u64).unwrap_or(0));

    let base_file_hash = input_file
        .as_ref()
        .map(|f| f.blake3_hash.clone())
        .unwrap_or_default();

    let effective_input_hash = match &clean_input_text {
        Some(txt) if base_file_hash.is_empty() => blake3_hash_bytes(txt.as_bytes()),
        Some(txt) => {
            let combined = format!("{}::input_text::{}", base_file_hash, txt);
            blake3_hash_bytes(combined.as_bytes())
        }
        None => base_file_hash,
    };

    // Validate DAG topology and plan execution stages for Cloud Rust worker cluster
    let mut cloud_dag = req.dag.clone();
    cloud_dag.routing_policy = RoutingPolicy::ForceCloud;

    let server_hw = ClientHardwareProfile {
        has_webgpu: false,
        vram_estimate_mb: 0,
        hardware_concurrency: state.config.max_workers.max(1) as u32,
        is_mobile: false,
        network_bandwidth_mbps: 1000.0,
        file_size_bytes: input_size_bytes,
        cross_origin_isolated: true,
        wasm_simd_supported: true,
    };

    let plan = DagEngine::validate_and_plan(&cloud_dag, &server_hw, &effective_input_hash)?;
    let extra_params = req.params.unwrap_or(Value::Null);

    let canonical_job_spec = json!({
        "nodes": req.dag.nodes.iter().map(|n| json!({
            "id": n.id,
            "kind": n.kind,
            "params": n.params,
        })).collect::<Vec<_>>(),
        "edges": req.dag.edges.iter().map(|e| json!({
            "source": e.source,
            "source_port": e.source_port,
            "target": e.target,
            "target_port": e.target_port,
        })).collect::<Vec<_>>(),
        "extra_params": extra_params,
    });

    let cache_key =
        compute_node_cache_key_value(&effective_input_hash, "CloudDagJob", &canonical_job_spec);

    // 1. Deterministic BLAKE3 artifact cache lookup
    if let Some((cached_artifacts, cached_result)) = state.db.lookup_artifact_cache(&cache_key)? {
        let now = now_iso_utc();
        let throughput_mbps = compute_throughput_mbps(input_size_bytes, 1);
        let cached_job = JobRecord {
            id: format!("job_{}", Uuid::new_v4().simple()),
            workflow_id: req.dag.id.clone(),
            workflow_name: req.dag.name.clone(),
            input_file_id: input_file.as_ref().map(|f| f.id.clone()),
            status: JobStatus::Cached,
            cache_key,
            progress_pct: 100,
            current_node_id: None,
            elapsed_ms: 1,
            throughput_mbps,
            output_artifacts: cached_artifacts,
            result_json: cached_result,
            error: None,
            created_at: now.clone(),
            completed_at: Some(now),
        };

        state.db.insert_job(&cached_job)?;
        state.db.record_cloud_execution(
            input_size_bytes,
            true,
            plan.total_estimated_ms.max(50),
            0.008,
        )?;

        state.broadcast_ws(WsEvent::JobCompleted {
            job: cached_job.clone(),
        });
        if let Ok(stats) = state.current_platform_stats() {
            state.broadcast_ws(WsEvent::StatsUpdated(stats));
        }

        return Ok((StatusCode::OK, cached_job));
    }

    // 2. Bounded queue admission with backpressure (429 Too Many Requests when full)
    let job_id = format!("job_{}", Uuid::new_v4().simple());
    let created_at = now_iso_utc();
    let queued_record = JobRecord {
        id: job_id.clone(),
        workflow_id: req.dag.id.clone(),
        workflow_name: req.dag.name.clone(),
        input_file_id: input_file.as_ref().map(|f| f.id.clone()),
        status: JobStatus::Queued,
        cache_key: cache_key.clone(),
        progress_pct: 0,
        current_node_id: None,
        elapsed_ms: 0,
        throughput_mbps: 0.0,
        output_artifacts: Vec::new(),
        result_json: None,
        error: None,
        created_at,
        completed_at: None,
    };

    state.db.insert_job(&queued_record)?;
    state.queued_jobs.fetch_add(1, Ordering::SeqCst);

    let work_item = JobWorkItem {
        job_id: job_id.clone(),
        cache_key: cache_key.clone(),
        dag: cloud_dag,
        plan,
        input_file,
        input_text: clean_input_text,
        extra_params,
    };

    match state.job_tx.try_send(work_item) {
        Ok(()) => {
            state.broadcast_ws(WsEvent::JobQueued {
                job_id: queued_record.id.clone(),
                workflow_name: queued_record.workflow_name.clone(),
                cache_key,
            });
            if let Ok(stats) = state.current_platform_stats() {
                state.broadcast_ws(WsEvent::StatsUpdated(stats));
            }
            Ok((StatusCode::ACCEPTED, queued_record))
        }
        Err(mpsc::error::TrySendError::Full(_)) => {
            state.queued_jobs.fetch_sub(1, Ordering::SeqCst);
            let _ = state.db.delete_job(&job_id);
            Err(ApiError::TooManyRequests(format!(
                "Worker queue capacity ({}) reached; backpressure engaged",
                state.config.queue_capacity
            )))
        }
        Err(mpsc::error::TrySendError::Closed(_)) => {
            state.queued_jobs.fetch_sub(1, Ordering::SeqCst);
            let _ = state.db.delete_job(&job_id);
            Err(ApiError::Internal(
                "Background job worker pool is unavailable".to_string(),
            ))
        }
    }
}

/// Spawns the background bounded worker pool dispatcher loop.
pub fn spawn_worker_dispatcher(state: AppState, mut rx: mpsc::Receiver<JobWorkItem>) {
    let worker_seq = Arc::new(AtomicUsize::new(0));

    tokio::spawn(async move {
        while let Some(work) = rx.recv().await {
            let permit = match state.worker_semaphore.clone().acquire_owned().await {
                Ok(p) => p,
                Err(_) => break,
            };

            state.queued_jobs.fetch_sub(1, Ordering::SeqCst);
            state.active_workers.fetch_add(1, Ordering::SeqCst);

            let worker_id =
                (worker_seq.fetch_add(1, Ordering::Relaxed) % state.config.max_workers.max(1)) + 1;
            let guard = ActiveWorkerGuard {
                _permit: permit,
                active_counter: state.active_workers.clone(),
            };

            let task_state = state.clone();
            tokio::spawn(async move {
                let _guard = guard;
                execute_job_work(&task_state, work, worker_id).await;
            });
        }
    });
}

async fn execute_job_work(state: &AppState, work: JobWorkItem, worker_id: usize) {
    let started = Instant::now();
    let job_id = work.job_id.clone();

    let _ = state
        .db
        .update_job_progress(&job_id, JobStatus::Running, 2, None, 0, 0.0);
    state.broadcast_ws(WsEvent::JobStarted {
        job_id: job_id.clone(),
        worker_id,
    });
    if let Ok(stats) = state.current_platform_stats() {
        state.broadcast_ws(WsEvent::StatsUpdated(stats));
    }

    let run_result = run_dag_pipeline(state, &work, started).await;
    let total_elapsed_ms = started.elapsed().as_millis().max(1) as u64;

    match run_result {
        Ok((artifacts, result_val, bytes_processed)) => {
            let throughput_mbps = compute_throughput_mbps(bytes_processed, total_elapsed_ms);
            let result_opt = Some(result_val);

            if let Err(e) = state
                .db
                .save_artifact_cache(&work.cache_key, &artifacts, &result_opt)
            {
                tracing::warn!("Failed to persist artifact cache for {}: {}", job_id, e);
            }

            let completed_at = now_iso_utc();
            match state.db.complete_job(
                &job_id,
                JobStatus::Completed,
                total_elapsed_ms,
                throughput_mbps,
                &artifacts,
                &result_opt,
                &completed_at,
            ) {
                Ok(completed_record) => {
                    let _ = state
                        .db
                        .record_cloud_execution(bytes_processed, false, 0, 0.0);
                    state.broadcast_ws(WsEvent::JobCompleted {
                        job: completed_record,
                    });
                }
                Err(e) => {
                    tracing::error!("Failed to mark job {} completed: {}", job_id, e);
                }
            }
        }
        Err(err) => {
            let err_msg = err.to_string();
            tracing::warn!("Cloud Rust job {} failed: {}", job_id, err_msg);
            let completed_at = now_iso_utc();
            let _ = state
                .db
                .fail_job(&job_id, total_elapsed_ms, &err_msg, &completed_at);
            state.broadcast_ws(WsEvent::JobFailed {
                job_id,
                error: err_msg,
            });
        }
    }

    if let Ok(stats) = state.current_platform_stats() {
        state.broadcast_ws(WsEvent::StatsUpdated(stats));
    }
}

async fn run_dag_pipeline(
    state: &AppState,
    work: &JobWorkItem,
    job_started: Instant,
) -> Result<(Vec<JobArtifact>, Value, u64), ApiError> {
    let raw_bytes = if let Some(ref f) = work.input_file {
        tokio::fs::read(&f.blob_path).await.map_err(|e| {
            ApiError::Internal(format!(
                "Failed to read stored blob '{}' for file {}: {}",
                f.blob_path, f.id, e
            ))
        })?
    } else if let Some(ref txt) = work.input_text {
        txt.as_bytes().to_vec()
    } else {
        return Err(ApiError::BadRequest("Job has no input payload".to_string()));
    };

    let input_byte_len = raw_bytes.len() as u64;
    let input_stem = work
        .input_file
        .as_ref()
        .map(|f| extract_stem(&f.original_name))
        .unwrap_or_else(|| "document".to_string());

    let node_by_id: HashMap<&str, &alkyvo_core::DagNode> = work
        .dag
        .nodes
        .iter()
        .map(|n| (n.id.as_str(), n))
        .collect();

    let has_image_nodes = work.dag.nodes.iter().any(|n| {
        matches!(
            n.kind,
            NodeKind::ImageDecode
                | NodeKind::AiBackgroundRemoval
                | NodeKind::RustImageTransform
                | NodeKind::ImageEncode
        )
    });
    let has_audio_nodes = work.dag.nodes.iter().any(|n| {
        matches!(
            n.kind,
            NodeKind::AudioDecode | NodeKind::WhisperTranscribe | NodeKind::SubtitleFormatter
        )
    });
    let has_doc_nodes = work
        .dag
        .nodes
        .iter()
        .any(|n| matches!(n.kind, NodeKind::PdfOcrExtractor | NodeKind::StructuredDataParser));

    let preferred_image_format = detect_target_image_format(&work.dag, &work.extra_params);

    let mut ctx = PipelineContext {
        input_bytes: Arc::new(raw_bytes),
        input_stem,
        input_text_override: work.input_text.clone(),
        extra_params: work.extra_params.clone(),
        preferred_image_format,
        has_image_nodes,
        current_image_bytes: None,
        original_dims: None,
        output_dims: None,
        alpha_mask: None,
        alpha_feather_radius: 1,
        alpha_applied: false,
        encoded_image_format: None,
        has_audio_nodes,
        pcm_samples: None,
        pcm_sample_rate: 16_000,
        wav_meta: None,
        segments: None,
        subtitle_offset_ms: read_i64_param(&work.extra_params, &Value::Null, "offset_ms", 0),
        subtitle_max_chars: read_u64_param(&work.extra_params, &Value::Null, "max_chars_per_line", 42)
            as usize,
        srt_text: None,
        vtt_text: None,
        transcript_summary: None,
        has_doc_nodes,
        extracted_text: None,
        page_count: 1,
        structured_doc: None,
    };

    let total_nodes = work.plan.ordered_nodes.len().max(1);

    for (idx, planned) in work.plan.ordered_nodes.iter().enumerate() {
        let start_pct = (((idx * 90) / total_nodes) + 5).clamp(5, 94) as u8;
        let done_pct = ((((idx + 1) * 90) / total_nodes) + 5).clamp(10, 96) as u8;
        let elapsed_so_far = job_started.elapsed().as_millis() as u64;

        let _ = state.db.update_job_progress(
            &work.job_id,
            JobStatus::Running,
            start_pct,
            Some(&planned.node_id),
            elapsed_so_far,
            compute_throughput_mbps(input_byte_len, elapsed_so_far.max(1)),
        );

        state.broadcast_ws(WsEvent::NodeProgress {
            job_id: work.job_id.clone(),
            node_id: planned.node_id.clone(),
            node_kind: planned.kind,
            label: planned.label.clone(),
            status: "Running".to_string(),
            progress_pct: start_pct,
            elapsed_ms: elapsed_so_far,
            throughput_mbps: compute_throughput_mbps(input_byte_len, elapsed_so_far.max(1)),
            target: ExecutionTarget::CloudRustWorker,
        });

        let node_params = node_by_id
            .get(planned.node_id.as_str())
            .map(|n| &n.params)
            .unwrap_or(&Value::Null);

        let node_timer = Instant::now();
        execute_single_node(state, planned.kind, node_params, &mut ctx).await?;
        let node_elapsed_ms = node_timer.elapsed().as_millis().max(1) as u64;
        let node_mbps = compute_throughput_mbps(input_byte_len, node_elapsed_ms);

        let _ = state.db.update_job_progress(
            &work.job_id,
            JobStatus::Running,
            done_pct,
            Some(&planned.node_id),
            job_started.elapsed().as_millis() as u64,
            node_mbps,
        );

        state.broadcast_ws(WsEvent::NodeProgress {
            job_id: work.job_id.clone(),
            node_id: planned.node_id.clone(),
            node_kind: planned.kind,
            label: planned.label.clone(),
            status: "Completed".to_string(),
            progress_pct: done_pct,
            elapsed_ms: node_elapsed_ms,
            throughput_mbps: node_mbps,
            target: ExecutionTarget::CloudRustWorker,
        });
    }

    let (artifacts, result_json) = finalize_pipeline_outputs(state, &mut ctx).await?;
    let output_bytes: u64 = artifacts.iter().map(|a| a.size_bytes).sum();
    let total_bytes_processed = input_byte_len.saturating_add(output_bytes);

    Ok((artifacts, result_json, total_bytes_processed))
}

async fn execute_single_node(
    state: &AppState,
    kind: NodeKind,
    node_params: &Value,
    ctx: &mut PipelineContext,
) -> Result<(), ApiError> {
    match kind {
        NodeKind::FileInput => {
            if ctx.input_bytes.is_empty() && ctx.input_text_override.is_none() {
                return Err(ApiError::BadRequest("Empty input buffer".to_string()));
            }
            Ok(())
        }

        NodeKind::ImageDecode => {
            let src = ctx.input_bytes.clone();
            let dims = tokio::task::spawn_blocking(move || inspect_image_dimensions(&src))
                .await
                .map_err(|e| ApiError::Internal(format!("Join error: {}", e)))??;
            ctx.original_dims = Some(dims);
            ctx.output_dims = Some(dims);
            if ctx.current_image_bytes.is_none() {
                ctx.current_image_bytes = Some((*ctx.input_bytes).clone());
            }
            Ok(())
        }

        NodeKind::AiBackgroundRemoval => {
            let enabled = read_bool_param(node_params, &ctx.extra_params, "enabled", true)
                && read_bool_param(&ctx.extra_params, node_params, "use_ai_cutout", true);
            ctx.alpha_feather_radius =
                read_u64_param(node_params, &ctx.extra_params, "feather_radius", 1) as u32;

            let src_bytes = ctx
                .current_image_bytes
                .clone()
                .unwrap_or_else(|| (*ctx.input_bytes).clone());

            if ctx.original_dims.is_none() {
                ctx.original_dims = Some(inspect_image_dimensions(&src_bytes)?);
            }

            if enabled {
                let (mask, mw, mh) = tokio::task::spawn_blocking(move || {
                    estimate_foreground_alpha_mask(&src_bytes)
                })
                .await
                .map_err(|e| ApiError::Internal(format!("Join error: {}", e)))??;
                ctx.alpha_mask = Some((mask, mw, mh));
                ctx.alpha_applied = false;
            }
            Ok(())
        }

        NodeKind::RustImageTransform => {
            let mut src_bytes = ctx
                .current_image_bytes
                .clone()
                .unwrap_or_else(|| (*ctx.input_bytes).clone());

            if ctx.original_dims.is_none() {
                ctx.original_dims = Some(inspect_image_dimensions(&src_bytes)?);
            }

            let backdrop_mode = read_str_param(
                node_params,
                &ctx.extra_params,
                "backdrop_mode",
                "transparent",
            );
            let solid_color =
                read_rgba_param(node_params, &ctx.extra_params, "solid_color", [15, 23, 42, 255]);
            let gradient_end_color = read_rgba_param(
                node_params,
                &ctx.extra_params,
                "gradient_end_color",
                [56, 189, 248, 255],
            );
            let feather_radius = read_u64_param(
                node_params,
                &ctx.extra_params,
                "feather_radius",
                ctx.alpha_feather_radius as u64,
            ) as u32;
            let resize_width = read_opt_u32_param(node_params, &ctx.extra_params, "resize_width");
            let resize_height = read_opt_u32_param(node_params, &ctx.extra_params, "resize_height");
            let preserve_aspect =
                read_bool_param(node_params, &ctx.extra_params, "preserve_aspect", true);
            let brightness =
                read_i64_param(node_params, &ctx.extra_params, "brightness", 0) as i32;
            let contrast = read_f64_param(node_params, &ctx.extra_params, "contrast", 0.0) as f32;
            let grayscale = read_bool_param(node_params, &ctx.extra_params, "grayscale", false);
            let crop = read_crop_param(node_params, &ctx.extra_params);
            let target_fmt = read_str_param(
                node_params,
                &ctx.extra_params,
                "output_format",
                &ctx.preferred_image_format,
            );
            let fmt = normalize_image_format(&target_fmt);

            // If crop is requested alongside an unapplied AI mask, crop first in lossless PNG
            if let Some(crop_rect) = crop {
                if ctx.alpha_mask.is_some() && !ctx.alpha_applied {
                    let crop_only = ImageTransformParams {
                        crop: Some(crop_rect),
                        output_format: "png".to_string(),
                        ..Default::default()
                    };
                    let cropped_src = src_bytes;
                    src_bytes = tokio::task::spawn_blocking(move || {
                        process_image_bytes(&cropped_src, &crop_only)
                    })
                    .await
                    .map_err(|e| ApiError::Internal(format!("Join error: {}", e)))??;
                    // Re-estimate mask on cropped frame so coordinates match
                    let mask_src = src_bytes.clone();
                    let (m, mw, mh) = tokio::task::spawn_blocking(move || {
                        estimate_foreground_alpha_mask(&mask_src)
                    })
                    .await
                    .map_err(|e| ApiError::Internal(format!("Join error: {}", e)))??;
                    ctx.alpha_mask = Some((m, mw, mh));
                }
            }

            let out_bytes = if let Some((ref mask, mw, mh)) = ctx.alpha_mask {
                if !ctx.alpha_applied {
                    let mask_cloned = mask.clone();
                    let opts = AlphaComposeOptions {
                        backdrop_mode,
                        solid_color,
                        gradient_end_color,
                        feather_radius,
                        resize_width,
                        resize_height,
                        brightness,
                        contrast,
                        grayscale,
                        output_format: fmt.clone(),
                    };
                    let res = tokio::task::spawn_blocking(move || {
                        compose_alpha_mask(&src_bytes, &mask_cloned, mw, mh, &opts)
                    })
                    .await
                    .map_err(|e| ApiError::Internal(format!("Join error: {}", e)))??;
                    ctx.alpha_applied = true;
                    res
                } else {
                    let backdrop_color = if backdrop_mode.eq_ignore_ascii_case("solid") {
                        Some(solid_color)
                    } else {
                        None
                    };
                    let xform = ImageTransformParams {
                        resize_width,
                        resize_height,
                        preserve_aspect,
                        crop,
                        brightness,
                        contrast,
                        grayscale,
                        backdrop_color,
                        output_format: fmt.clone(),
                    };
                    tokio::task::spawn_blocking(move || process_image_bytes(&src_bytes, &xform))
                        .await
                        .map_err(|e| ApiError::Internal(format!("Join error: {}", e)))??
                }
            } else {
                let backdrop_color = if backdrop_mode.eq_ignore_ascii_case("solid") {
                    Some(solid_color)
                } else {
                    read_opt_rgba_param(node_params, &ctx.extra_params, "backdrop_color")
                };
                let xform = ImageTransformParams {
                    resize_width,
                    resize_height,
                    preserve_aspect,
                    crop,
                    brightness,
                    contrast,
                    grayscale,
                    backdrop_color,
                    output_format: fmt.clone(),
                };
                tokio::task::spawn_blocking(move || process_image_bytes(&src_bytes, &xform))
                    .await
                    .map_err(|e| ApiError::Internal(format!("Join error: {}", e)))??
            };

            let dims = inspect_image_dimensions(&out_bytes)?;
            ctx.output_dims = Some(dims);
            ctx.current_image_bytes = Some(out_bytes);
            ctx.encoded_image_format = Some(fmt);
            Ok(())
        }

        NodeKind::ImageEncode => {
            let raw_fmt = read_str_param(
                node_params,
                &ctx.extra_params,
                "output_format",
                &ctx.preferred_image_format,
            );
            let fmt = normalize_image_format(&raw_fmt);

            let src_bytes = ctx
                .current_image_bytes
                .clone()
                .unwrap_or_else(|| (*ctx.input_bytes).clone());

            if ctx.original_dims.is_none() {
                ctx.original_dims = Some(inspect_image_dimensions(&src_bytes)?);
            }

            // If DAG skipped RustImageTransform (`AiBackgroundRemoval -> ImageEncode`), composite mask here
            if let Some((ref mask, mw, mh)) = ctx.alpha_mask {
                if !ctx.alpha_applied {
                    let mask_cloned = mask.clone();
                    let opts = AlphaComposeOptions {
                        feather_radius: ctx.alpha_feather_radius,
                        output_format: fmt.clone(),
                        ..Default::default()
                    };
                    let out = tokio::task::spawn_blocking(move || {
                        compose_alpha_mask(&src_bytes, &mask_cloned, mw, mh, &opts)
                    })
                    .await
                    .map_err(|e| ApiError::Internal(format!("Join error: {}", e)))??;
                    ctx.output_dims = Some(inspect_image_dimensions(&out)?);
                    ctx.current_image_bytes = Some(out);
                    ctx.alpha_applied = true;
                    ctx.encoded_image_format = Some(fmt);
                    return Ok(());
                }
            }

            // Re-encode only if current buffer isn't already encoded in target format
            let already_matches = ctx
                .encoded_image_format
                .as_deref()
                .map(|cur| cur == fmt)
                .unwrap_or(false);

            if !already_matches {
                let fmt_clone = fmt.clone();
                let out = tokio::task::spawn_blocking(move || {
                    process_image_bytes(
                        &src_bytes,
                        &ImageTransformParams {
                            output_format: fmt_clone,
                            ..Default::default()
                        },
                    )
                })
                .await
                .map_err(|e| ApiError::Internal(format!("Join error: {}", e)))??;
                ctx.output_dims = Some(inspect_image_dimensions(&out)?);
                ctx.current_image_bytes = Some(out);
                ctx.encoded_image_format = Some(fmt);
            } else if ctx.output_dims.is_none() {
                ctx.output_dims = Some(inspect_image_dimensions(&src_bytes)?);
            }

            Ok(())
        }

        NodeKind::AudioDecode => {
            let target_rate =
                read_u64_param(node_params, &ctx.extra_params, "target_sample_rate", 16_000) as u32;
            let peak_buckets =
                read_u64_param(node_params, &ctx.extra_params, "peak_buckets", 96) as usize;
            let wav_src = ctx.input_bytes.clone();

            let (samples, meta) = tokio::task::spawn_blocking(move || {
                decode_wav_to_mono_f32(&wav_src, target_rate, peak_buckets.max(16))
            })
            .await
            .map_err(|e| ApiError::Internal(format!("Join error: {}", e)))??;

            ctx.pcm_sample_rate = if target_rate > 0 {
                target_rate
            } else {
                meta.sample_rate
            };
            ctx.pcm_samples = Some(Arc::new(samples));
            ctx.wav_meta = Some(meta);
            Ok(())
        }

        NodeKind::WhisperTranscribe => {
            if ctx.pcm_samples.is_none() {
                let wav_src = ctx.input_bytes.clone();
                let (samples, meta) = tokio::task::spawn_blocking(move || {
                    decode_wav_to_mono_f32(&wav_src, 16_000, 96)
                })
                .await
                .map_err(|e| ApiError::Internal(format!("Join error: {}", e)))??;
                ctx.pcm_sample_rate = 16_000;
                ctx.pcm_samples = Some(Arc::new(samples));
                ctx.wav_meta = Some(meta);
            }

            let pcm = ctx.pcm_samples.clone().unwrap_or_default();
            let sr = ctx.pcm_sample_rate.max(1);
            let duration_secs = ctx
                .wav_meta
                .as_ref()
                .map(|m| m.duration_secs)
                .unwrap_or_else(|| pcm.len() as f64 / sr as f64);

            // Optional external Whisper / OpenAI-compatible JSON endpoint if explicitly configured
            let mut segments = if let Some(ref endpoint) = state.config.ai_endpoint {
                try_remote_audio_transcription(endpoint, &ctx.input_bytes).await
            } else {
                None
            }
            .unwrap_or_default();

            if segments.is_empty() {
                segments =
                    tokio::task::spawn_blocking(move || detect_speech_segments_vad(&pcm, sr))
                        .await
                        .map_err(|e| ApiError::Internal(format!("Join error: {}", e)))?;
            }

            if segments.is_empty() {
                let end_ms = ((duration_secs * 1000.0).round() as u64).max(500);
                segments.push(SubtitleSegment {
                    index: 1,
                    start_ms: 0,
                    end_ms,
                    text: "Low-amplitude audio stream analyzed by Cloud Rust VAD engine."
                        .to_string(),
                    confidence: Some(0.80),
                });
            }

            ctx.segments = Some(segments);
            Ok(())
        }

        NodeKind::SubtitleFormatter => {
            ensure_audio_segments_ready(ctx).await?;
            let offset_ms = read_i64_param(
                node_params,
                &ctx.extra_params,
                "offset_ms",
                ctx.subtitle_offset_ms,
            );
            let max_chars = read_u64_param(
                node_params,
                &ctx.extra_params,
                "max_chars_per_line",
                ctx.subtitle_max_chars as u64,
            ) as usize;
            ctx.subtitle_offset_ms = offset_ms;
            ctx.subtitle_max_chars = max_chars.max(8);

            let segs = ctx.segments.as_deref().unwrap_or(&[]);
            let srt = format_subtitles(segs, "srt", offset_ms, ctx.subtitle_max_chars)?;
            let vtt = format_subtitles(segs, "vtt", offset_ms, ctx.subtitle_max_chars)?;
            let txt = format_subtitles(segs, "txt", offset_ms, ctx.subtitle_max_chars)?;

            ctx.srt_text = Some(srt);
            ctx.vtt_text = Some(vtt);
            ctx.extracted_text = Some(txt);
            Ok(())
        }

        NodeKind::TextSummarizer => {
            let max_kp =
                read_u64_param(node_params, &ctx.extra_params, "max_key_points", 5) as usize;

            if ctx.has_audio_nodes || ctx.segments.is_some() {
                ensure_audio_segments_ready(ctx).await?;
                let segs = ctx.segments.clone().unwrap_or_default();
                let mut summary =
                    tokio::task::spawn_blocking(move || summarize_transcript(&segs, max_kp))
                        .await
                        .map_err(|e| ApiError::Internal(format!("Join error: {}", e)))?;

                if let Some(ref ollama_url) = state.config.ollama_url {
                    if let Some(llm_summary) =
                        try_ollama_summary(ollama_url, &summary.clean_text).await
                    {
                        summary.summary = llm_summary;
                    }
                }
                ctx.transcript_summary = Some(summary);
            } else {
                let raw_text = resolve_document_raw_text(ctx).await?;
                let pseudo_segments = build_text_segments(&raw_text);
                let mut summary = tokio::task::spawn_blocking(move || {
                    summarize_transcript(&pseudo_segments, max_kp)
                })
                .await
                .map_err(|e| ApiError::Internal(format!("Join error: {}", e)))?;

                if let Some(ref ollama_url) = state.config.ollama_url {
                    if let Some(llm_summary) = try_ollama_summary(ollama_url, &raw_text).await {
                        summary.summary = llm_summary;
                    }
                }
                ctx.extracted_text = Some(raw_text);
                ctx.transcript_summary = Some(summary);
            }
            Ok(())
        }

        NodeKind::PdfOcrExtractor => {
            let text = resolve_document_raw_text(ctx).await?;
            ctx.extracted_text = Some(text);
            Ok(())
        }

        NodeKind::StructuredDataParser => {
            let raw_text = match &ctx.extracted_text {
                Some(existing) => existing.clone(),
                None => {
                    let t = resolve_document_raw_text(ctx).await?;
                    ctx.extracted_text = Some(t.clone());
                    t
                }
            };

            let mut structured =
                tokio::task::spawn_blocking(move || extract_structured_document(&raw_text))
                    .await
                    .map_err(|e| ApiError::Internal(format!("Join error: {}", e)))?;

            if let Some(ref ollama_url) = state.config.ollama_url {
                if let Some(ref raw) = ctx.extracted_text {
                    if let Some(llm_summary) = try_ollama_summary(ollama_url, raw).await {
                        structured.summary = llm_summary;
                    }
                }
            }

            ctx.structured_doc = Some(structured);
            Ok(())
        }

        NodeKind::CloudSyncExport => Ok(()),
    }
}

async fn finalize_pipeline_outputs(
    state: &AppState,
    ctx: &mut PipelineContext,
) -> Result<(Vec<JobArtifact>, Value), ApiError> {
    let mut artifacts: Vec<JobArtifact> = Vec::new();

    // 1. Image Pipeline Output
    if ctx.has_image_nodes {
        if ctx.alpha_mask.is_some() && !ctx.alpha_applied {
            let (mask, mw, mh) = ctx.alpha_mask.clone().unwrap();
            let src = ctx
                .current_image_bytes
                .clone()
                .unwrap_or_else(|| (*ctx.input_bytes).clone());
            let fmt = normalize_image_format(&ctx.preferred_image_format);
            let fmt_clone = fmt.clone();
            let feather = ctx.alpha_feather_radius;
            let composed = tokio::task::spawn_blocking(move || {
                compose_alpha_mask(
                    &src,
                    &mask,
                    mw,
                    mh,
                    &AlphaComposeOptions {
                        feather_radius: feather,
                        output_format: fmt_clone,
                        ..Default::default()
                    },
                )
            })
            .await
            .map_err(|e| ApiError::Internal(format!("Join error: {}", e)))??;
            ctx.output_dims = Some(inspect_image_dimensions(&composed)?);
            ctx.current_image_bytes = Some(composed);
            ctx.encoded_image_format = Some(fmt);
            ctx.alpha_applied = true;
        } else if ctx.current_image_bytes.is_none() || ctx.encoded_image_format.is_none() {
            let src = (*ctx.input_bytes).clone();
            let fmt = normalize_image_format(&ctx.preferred_image_format);
            let fmt_clone = fmt.clone();
            let encoded = tokio::task::spawn_blocking(move || {
                process_image_bytes(
                    &src,
                    &ImageTransformParams {
                        output_format: fmt_clone,
                        ..Default::default()
                    },
                )
            })
            .await
            .map_err(|e| ApiError::Internal(format!("Join error: {}", e)))??;
            ctx.output_dims = Some(inspect_image_dimensions(&encoded)?);
            ctx.current_image_bytes = Some(encoded);
            ctx.encoded_image_format = Some(fmt);
        }

        let img_bytes = ctx.current_image_bytes.as_ref().ok_or_else(|| {
            ApiError::Internal("Image pipeline produced no output buffer".to_string())
        })?;
        let fmt = ctx
            .encoded_image_format
            .clone()
            .unwrap_or_else(|| "png".to_string());
        let (ext, mime) = image_format_ext_and_mime(&fmt);
        let out_dims = match ctx.output_dims {
            Some(d) => d,
            None => inspect_image_dimensions(img_bytes)?,
        };
        let orig_dims = ctx.original_dims.unwrap_or(out_dims);
        let out_hash = blake3_hash_bytes(img_bytes);

        let file_name = format!("{}_studio.{}", ctx.input_stem, ext);
        let label = format!("Studio Image ({})", fmt.to_ascii_uppercase());
        let art = persist_generated_artifact(state, &label, &file_name, mime, img_bytes).await?;
        artifacts.push(art);

        let result_json = json!({
            "blake3_hash": out_hash,
            "format": fmt,
            "mime_type": mime,
            "original_width": orig_dims.width,
            "original_height": orig_dims.height,
            "output_width": out_dims.width,
            "output_height": out_dims.height,
            "size_bytes": img_bytes.len(),
            "ai_cutout_applied": ctx.alpha_applied,
        });

        return Ok((artifacts, result_json));
    }

    // 2. Audio Pipeline Output
    if ctx.has_audio_nodes {
        ensure_audio_segments_ready(ctx).await?;
        let segs = ctx.segments.clone().unwrap_or_default();

        let srt = match &ctx.srt_text {
            Some(s) => s.clone(),
            None => format_subtitles(
                &segs,
                "srt",
                ctx.subtitle_offset_ms,
                ctx.subtitle_max_chars,
            )?,
        };
        let vtt = match &ctx.vtt_text {
            Some(v) => v.clone(),
            None => format_subtitles(
                &segs,
                "vtt",
                ctx.subtitle_offset_ms,
                ctx.subtitle_max_chars,
            )?,
        };
        let summary = match &ctx.transcript_summary {
            Some(sum) => sum.clone(),
            None => summarize_transcript(&segs, 5),
        };

        let duration_secs = ctx
            .wav_meta
            .as_ref()
            .map(|m| m.duration_secs)
            .unwrap_or(summary.duration_secs);
        let peaks = ctx
            .wav_meta
            .as_ref()
            .map(|m| m.peaks.clone())
            .unwrap_or_default();

        let srt_art = persist_generated_artifact(
            state,
            "SubRip Subtitles (.srt)",
            &format!("{}.srt", ctx.input_stem),
            "application/x-subrip",
            srt.as_bytes(),
        )
        .await?;
        let vtt_art = persist_generated_artifact(
            state,
            "WebVTT Subtitles (.vtt)",
            &format!("{}.vtt", ctx.input_stem),
            "text/vtt",
            vtt.as_bytes(),
        )
        .await?;

        let result_json = json!({
            "segments": segs,
            "srt": srt,
            "vtt": vtt,
            "clean_text": summary.clean_text,
            "summary": summary,
            "peaks": peaks,
            "duration_secs": duration_secs,
        });

        let json_bytes = serde_json::to_vec_pretty(&result_json)
            .map_err(|e| ApiError::Internal(format!("JSON serialize error: {}", e)))?;
        let json_art = persist_generated_artifact(
            state,
            "Transcript & Summary (.json)",
            &format!("{}_transcript.json", ctx.input_stem),
            "application/json",
            &json_bytes,
        )
        .await?;

        artifacts.push(srt_art);
        artifacts.push(vtt_art);
        artifacts.push(json_art);

        return Ok((artifacts, result_json));
    }

    // 3. Document / PDF / OCR Intelligence Pipeline Output
    if ctx.has_doc_nodes {
        let raw_text = match &ctx.extracted_text {
            Some(t) => t.clone(),
            None => resolve_document_raw_text(ctx).await?,
        };
        let structured = match &ctx.structured_doc {
            Some(s) => s.clone(),
            None => {
                let raw_clone = raw_text.clone();
                tokio::task::spawn_blocking(move || extract_structured_document(&raw_clone))
                    .await
                    .map_err(|e| ApiError::Internal(format!("Join error: {}", e)))?
            }
        };

        let mut doc_value = serde_json::to_value(&structured)
            .map_err(|e| ApiError::Internal(format!("JSON value error: {}", e)))?;
        if let Value::Object(ref mut map) = doc_value {
            map.insert("raw_text".to_string(), Value::String(raw_text));
            map.insert("page_count".to_string(), json!(ctx.page_count));
        }

        let json_bytes = serde_json::to_vec_pretty(&doc_value)
            .map_err(|e| ApiError::Internal(format!("JSON serialize error: {}", e)))?;
        let json_art = persist_generated_artifact(
            state,
            "Structured Document (.json)",
            &format!("{}_structured.json", ctx.input_stem),
            "application/json",
            &json_bytes,
        )
        .await?;
        artifacts.push(json_art);

        if !structured.csv.is_empty() {
            let csv_art = persist_generated_artifact(
                state,
                "Extracted Tables (.csv)",
                &format!("{}_tables.csv", ctx.input_stem),
                "text/csv",
                structured.csv.as_bytes(),
            )
            .await?;
            artifacts.push(csv_art);
        }

        let md_content = if structured.clean_markdown.is_empty() {
            "# Extracted Document\n\n*(No textual content detected)*\n"
        } else {
            structured.clean_markdown.as_str()
        };
        let md_art = persist_generated_artifact(
            state,
            "Clean Markdown (.md)",
            &format!("{}_clean.md", ctx.input_stem),
            "text/markdown",
            md_content.as_bytes(),
        )
        .await?;
        artifacts.push(md_art);

        return Ok((artifacts, doc_value));
    }

    // 4. Pure Text Summary or Passthrough Export DAG
    if let Some(ref summary) = ctx.transcript_summary {
        let val = serde_json::to_value(summary)
            .map_err(|e| ApiError::Internal(format!("JSON value error: {}", e)))?;
        let json_bytes = serde_json::to_vec_pretty(&val)
            .map_err(|e| ApiError::Internal(format!("JSON serialize error: {}", e)))?;
        let art = persist_generated_artifact(
            state,
            "Text Summary (.json)",
            &format!("{}_summary.json", ctx.input_stem),
            "application/json",
            &json_bytes,
        )
        .await?;
        artifacts.push(art);
        return Ok((artifacts, val));
    }

    let passthrough_hash = blake3_hash_bytes(&ctx.input_bytes);
    let art = persist_generated_artifact(
        state,
        "Exported Binary Artifact",
        &format!("{}_export.bin", ctx.input_stem),
        "application/octet-stream",
        &ctx.input_bytes,
    )
    .await?;
    artifacts.push(art);

    Ok((
        artifacts,
        json!({
            "blake3_hash": passthrough_hash,
            "size_bytes": ctx.input_bytes.len(),
        }),
    ))
}

async fn ensure_audio_segments_ready(ctx: &mut PipelineContext) -> Result<(), ApiError> {
    if ctx.segments.is_some() {
        return Ok(());
    }
    if ctx.pcm_samples.is_none() {
        let wav_src = ctx.input_bytes.clone();
        let (samples, meta) = tokio::task::spawn_blocking(move || {
            decode_wav_to_mono_f32(&wav_src, 16_000, 96)
        })
        .await
        .map_err(|e| ApiError::Internal(format!("Join error: {}", e)))??;
        ctx.pcm_sample_rate = 16_000;
        ctx.pcm_samples = Some(Arc::new(samples));
        ctx.wav_meta = Some(meta);
    }

    let pcm = ctx.pcm_samples.clone().unwrap_or_default();
    let sr = ctx.pcm_sample_rate.max(1);
    let mut segs = tokio::task::spawn_blocking(move || detect_speech_segments_vad(&pcm, sr))
        .await
        .map_err(|e| ApiError::Internal(format!("Join error: {}", e)))?;

    if segs.is_empty() {
        let dur_ms = ctx
            .wav_meta
            .as_ref()
            .map(|m| (m.duration_secs * 1000.0).round() as u64)
            .unwrap_or(1000)
            .max(500);
        segs.push(SubtitleSegment {
            index: 1,
            start_ms: 0,
            end_ms: dur_ms,
            text: "Audio track processed by Cloud Rust speech engine.".to_string(),
            confidence: Some(0.80),
        });
    }
    ctx.segments = Some(segs);
    Ok(())
}

async fn resolve_document_raw_text(ctx: &mut PipelineContext) -> Result<String, ApiError> {
    if let Some(ref pre) = ctx.input_text_override {
        if !pre.trim().is_empty() {
            if ctx.input_bytes.starts_with(b"%PDF") {
                ctx.page_count = estimate_pdf_page_count(&ctx.input_bytes);
            }
            return Ok(pre.clone());
        }
    }

    let bytes = ctx.input_bytes.clone();
    if bytes.starts_with(b"%PDF") {
        ctx.page_count = estimate_pdf_page_count(&bytes);
        let extracted = tokio::task::spawn_blocking(move || extract_text_from_pdf_bytes(&bytes))
            .await
            .map_err(|e| ApiError::Internal(format!("Join error: {}", e)))?;
        return Ok(extracted);
    }

    if is_encoded_image_magic(&bytes) {
        let dims = inspect_image_dimensions(&bytes).map_err(|e: CoreError| ApiError::from(e))?;
        let hash = blake3_hash_bytes(&bytes);
        let fmt = if bytes.starts_with(b"\x89PNG") {
            "PNG"
        } else if bytes.starts_with(b"\xFF\xD8") {
            "JPEG"
        } else {
            "WEBP"
        };
        return Ok(format!(
            "SCANNED IMAGE DOCUMENT METADATA\nFormat: {}\nDimensions: {}x{}\nSize_Bytes: {}\nBLAKE3: {}",
            fmt,
            dims.width,
            dims.height,
            bytes.len(),
            hash
        ));
    }

    Ok(String::from_utf8_lossy(&bytes).trim().to_string())
}

async fn try_ollama_summary(ollama_url: &str, text: &str) -> Option<String> {
    let snippet: String = text.chars().take(3000).collect();
    if snippet.trim().is_empty() {
        return None;
    }

    let endpoint = format!("{}/api/generate", ollama_url.trim_end_matches('/'));
    let client = reqwest::Client::builder()
        .timeout(Duration::from_secs(4))
        .build()
        .ok()?;

    let resp = client
        .post(&endpoint)
        .json(&json!({
            "model": "llama3.2:1b",
            "prompt": format!("Summarize the following content concisely in 2 sentences:\n\n{}", snippet),
            "stream": false,
        }))
        .send()
        .await
        .ok()?;

    if !resp.status().is_success() {
        return None;
    }
    let val: Value = resp.json().await.ok()?;
    val.get("response")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(String::from)
}

async fn try_remote_audio_transcription(
    ai_endpoint: &str,
    audio_bytes: &[u8],
) -> Option<Vec<SubtitleSegment>> {
    let client = reqwest::Client::builder()
        .timeout(Duration::from_secs(8))
        .build()
        .ok()?;

    let resp = client
        .post(ai_endpoint)
        .header("Content-Type", "audio/wav")
        .body(audio_bytes.to_vec())
        .send()
        .await
        .ok()?;

    if !resp.status().is_success() {
        return None;
    }
    let body: Value = resp.json().await.ok()?;
    if let Some(arr) = body.get("segments").and_then(Value::as_array) {
        let parsed: Vec<SubtitleSegment> = arr
            .iter()
            .enumerate()
            .filter_map(|(i, item)| {
                let text = item.get("text")?.as_str()?.trim().to_string();
                if text.is_empty() {
                    return None;
                }
                let start_ms = item
                    .get("start_ms")
                    .and_then(Value::as_u64)
                    .or_else(|| {
                        item.get("start")
                            .and_then(Value::as_f64)
                            .map(|s| (s * 1000.0).round() as u64)
                    })
                    .unwrap_or((i as u64) * 2000);
                let end_ms = item
                    .get("end_ms")
                    .and_then(Value::as_u64)
                    .or_else(|| {
                        item.get("end")
                            .and_then(Value::as_f64)
                            .map(|s| (s * 1000.0).round() as u64)
                    })
                    .unwrap_or(start_ms + 1800);
                Some(SubtitleSegment {
                    index: i + 1,
                    start_ms,
                    end_ms: end_ms.max(start_ms + 100),
                    text,
                    confidence: Some(0.95),
                })
            })
            .collect();
        if !parsed.is_empty() {
            return Some(parsed);
        }
    }
    None
}

fn build_text_segments(raw_text: &str) -> Vec<SubtitleSegment> {
    let mut segs = Vec::new();
    let mut cursor_ms = 0u64;
    for (idx, line) in raw_text
        .lines()
        .map(str::trim)
        .filter(|l| !l.is_empty())
        .enumerate()
    {
        let words = line.split_whitespace().count().max(1) as u64;
        let dur_ms = (words * 380).max(800);
        segs.push(SubtitleSegment {
            index: idx + 1,
            start_ms: cursor_ms,
            end_ms: cursor_ms + dur_ms,
            text: line.to_string(),
            confidence: None,
        });
        cursor_ms += dur_ms;
    }
    segs
}

fn estimate_pdf_page_count(pdf_bytes: &[u8]) -> usize {
    let mut pages = 0usize;
    let needle = b"/Type /Page";
    let needle_compact = b"/Type/Page";

    for (i, win) in pdf_bytes.windows(needle.len() + 1).enumerate() {
        if &win[..needle.len()] == needle && win[needle.len()] != b's' {
            pages += 1;
        } else if i + needle_compact.len() < pdf_bytes.len()
            && &pdf_bytes[i..i + needle_compact.len()] == needle_compact
            && pdf_bytes[i + needle_compact.len()] != b's'
        {
            pages += 1;
        }
    }
    pages.max(1)
}

fn is_encoded_image_magic(bytes: &[u8]) -> bool {
    if bytes.len() >= 12 {
        if &bytes[0..4] == b"\x89PNG" || &bytes[0..2] == b"\xFF\xD8" {
            return true;
        }
        if &bytes[0..4] == b"RIFF" && &bytes[8..12] == b"WEBP" {
            return true;
        }
    }
    false
}

fn detect_target_image_format(dag: &DagGraph, extra_params: &Value) -> String {
    for node in dag.nodes.iter().rev() {
        if matches!(
            node.kind,
            NodeKind::ImageEncode | NodeKind::RustImageTransform
        ) {
            if let Some(s) = node.params.get("output_format").and_then(Value::as_str) {
                return normalize_image_format(s);
            }
        }
    }
    if let Some(s) = extra_params.get("output_format").and_then(Value::as_str) {
        return normalize_image_format(s);
    }
    "png".to_string()
}

fn normalize_image_format(raw: &str) -> String {
    match raw.trim().trim_start_matches('.').to_ascii_lowercase().as_str() {
        "webp" => "webp".to_string(),
        "jpg" | "jpeg" => "jpeg".to_string(),
        _ => "png".to_string(),
    }
}

fn image_format_ext_and_mime(fmt: &str) -> (&'static str, &'static str) {
    match fmt {
        "webp" => ("webp", "image/webp"),
        "jpeg" | "jpg" => ("jpg", "image/jpeg"),
        _ => ("png", "image/png"),
    }
}

fn extract_stem(file_name: &str) -> String {
    let stem = Path::new(file_name)
        .file_stem()
        .and_then(|s| s.to_str())
        .unwrap_or("artifact")
        .trim();
    if stem.is_empty() {
        "artifact".to_string()
    } else {
        stem.chars()
            .map(|c| {
                if c.is_ascii_alphanumeric() || c == '-' || c == '_' {
                    c
                } else {
                    '_'
                }
            })
            .collect()
    }
}

fn compute_throughput_mbps(bytes: u64, elapsed_ms: u64) -> f64 {
    if bytes == 0 || elapsed_ms == 0 {
        return 0.0;
    }
    let mb = bytes as f64 / (1024.0 * 1024.0);
    let secs = (elapsed_ms as f64 / 1000.0).max(0.001);
    ((mb / secs) * 100.0).round() / 100.0
}

fn lookup_param<'a>(primary: &'a Value, fallback: &'a Value, key: &str) -> Option<&'a Value> {
    primary
        .get(key)
        .filter(|v| !v.is_null())
        .or_else(|| fallback.get(key).filter(|v| !v.is_null()))
}

fn read_str_param(primary: &Value, fallback: &Value, key: &str, default: &str) -> String {
    lookup_param(primary, fallback, key)
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or(default)
        .to_string()
}

fn read_bool_param(primary: &Value, fallback: &Value, key: &str, default: bool) -> bool {
    lookup_param(primary, fallback, key)
        .and_then(Value::as_bool)
        .unwrap_or(default)
}

fn read_u64_param(primary: &Value, fallback: &Value, key: &str, default: u64) -> u64 {
    lookup_param(primary, fallback, key)
        .and_then(|v| {
            v.as_u64()
                .or_else(|| v.as_f64().map(|f| f.max(0.0).round() as u64))
        })
        .unwrap_or(default)
}

fn read_i64_param(primary: &Value, fallback: &Value, key: &str, default: i64) -> i64 {
    lookup_param(primary, fallback, key)
        .and_then(|v| v.as_i64().or_else(|| v.as_f64().map(|f| f.round() as i64)))
        .unwrap_or(default)
}

fn read_f64_param(primary: &Value, fallback: &Value, key: &str, default: f64) -> f64 {
    lookup_param(primary, fallback, key)
        .and_then(Value::as_f64)
        .unwrap_or(default)
}

fn read_opt_u32_param(primary: &Value, fallback: &Value, key: &str) -> Option<u32> {
    lookup_param(primary, fallback, key)
        .and_then(|v| {
            v.as_u64()
                .or_else(|| v.as_f64().map(|f| f.max(0.0).round() as u64))
        })
        .filter(|&n| n > 0 && n <= u32::MAX as u64)
        .map(|n| n as u32)
}

fn read_opt_rgba_param(primary: &Value, fallback: &Value, key: &str) -> Option<[u8; 4]> {
    let arr = lookup_param(primary, fallback, key)?.as_array()?;
    if arr.len() < 3 {
        return None;
    }
    let r = arr[0].as_u64()?.min(255) as u8;
    let g = arr[1].as_u64()?.min(255) as u8;
    let b = arr[2].as_u64()?.min(255) as u8;
    let a = arr
        .get(3)
        .and_then(Value::as_u64)
        .map(|v| v.min(255) as u8)
        .unwrap_or(255);
    Some([r, g, b, a])
}

fn read_rgba_param(primary: &Value, fallback: &Value, key: &str, default: [u8; 4]) -> [u8; 4] {
    read_opt_rgba_param(primary, fallback, key).unwrap_or(default)
}

fn read_crop_param(primary: &Value, fallback: &Value) -> Option<CropRect> {
    let val = lookup_param(primary, fallback, "crop")?;
    serde_json::from_value::<CropRect>(val.clone()).ok()
}
