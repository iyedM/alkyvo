use alkyvo_core::{ClientHardwareProfile, DagGraph, ExecutionTarget, NodeKind};
use serde::{Deserialize, Serialize};
use std::fmt;

/// `GET /api/v1/health` payload (`ARCHITECTURE.md` Section 4.1.1).
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct HealthResponse {
    pub status: String,
    pub version: String,
    pub uptime_secs: u64,
    pub sqlite_wal: bool,
    pub max_workers: usize,
    pub active_workers: usize,
    pub queue_capacity: usize,
    pub queued_jobs: usize,
    pub local_llm_available: bool,
}

/// Public file metadata returned by `POST /api/v1/files` & `GET /api/v1/files`.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct StoredFileRecord {
    pub id: String,
    pub blake3_hash: String,
    pub original_name: String,
    pub mime_type: String,
    pub size_bytes: u64,
    pub deduplicated: bool,
    pub download_url: String,
    pub created_at: String,
}

/// Internal file row including the content-addressable blob path on disk.
#[derive(Debug, Clone)]
pub struct DbFileRow {
    pub id: String,
    pub blake3_hash: String,
    pub original_name: String,
    pub mime_type: String,
    pub size_bytes: u64,
    pub blob_path: String,
    pub created_at: String,
}

impl DbFileRow {
    pub fn into_public(self, deduplicated: bool) -> StoredFileRecord {
        let download_url = format!("/api/v1/files/{}/download", self.id);
        StoredFileRecord {
            id: self.id,
            blake3_hash: self.blake3_hash,
            original_name: self.original_name,
            mime_type: self.mime_type,
            size_bytes: self.size_bytes,
            deduplicated,
            download_url,
            created_at: self.created_at,
        }
    }
}

/// Stored workflow record flattening `DagGraph` at the top level so clients can pass
/// items from `GET /api/v1/workflows` directly into `/api/v1/dag/plan` and `/api/v1/jobs`.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct WorkflowRecord {
    #[serde(flatten)]
    pub dag: DagGraph,
    pub is_preset: bool,
    pub updated_at: String,
}

/// `POST /api/v1/dag/plan` request payload (`ARCHITECTURE.md` Section 4.1.5).
#[derive(Debug, Clone, Deserialize)]
pub struct DagPlanRequest {
    pub dag: DagGraph,
    #[serde(default)]
    pub hardware: ClientHardwareProfile,
    #[serde(default)]
    pub input_hash: Option<String>,
}

/// Exact `PascalCase` job lifecycle states (`ARCHITECTURE.md` Section 4.1.6).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum JobStatus {
    Queued,
    Running,
    Completed,
    Failed,
    Cached,
}

impl JobStatus {
    pub fn as_str(&self) -> &'static str {
        match self {
            JobStatus::Queued => "Queued",
            JobStatus::Running => "Running",
            JobStatus::Completed => "Completed",
            JobStatus::Failed => "Failed",
            JobStatus::Cached => "Cached",
        }
    }

    pub fn from_db_str(s: &str) -> Self {
        match s {
            "Queued" => JobStatus::Queued,
            "Running" => JobStatus::Running,
            "Completed" => JobStatus::Completed,
            "Cached" => JobStatus::Cached,
            _ => JobStatus::Failed,
        }
    }
}

impl fmt::Display for JobStatus {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.as_str())
    }
}

/// Output artifact downloadable via `/api/v1/files/:id/download`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct JobArtifact {
    pub label: String,
    pub mime_type: String,
    pub file_id: String,
    pub download_url: String,
    pub size_bytes: u64,
}

/// Asynchronous Cloud Rust job record (`ARCHITECTURE.md` Section 4.1.6).
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct JobRecord {
    pub id: String,
    pub workflow_id: String,
    pub workflow_name: String,
    pub input_file_id: Option<String>,
    pub status: JobStatus,
    pub cache_key: String,
    pub progress_pct: u8,
    pub current_node_id: Option<String>,
    pub elapsed_ms: u64,
    pub throughput_mbps: f64,
    pub output_artifacts: Vec<JobArtifact>,
    pub result_json: Option<serde_json::Value>,
    pub error: Option<String>,
    pub created_at: String,
    pub completed_at: Option<String>,
}

/// `POST /api/v1/jobs` request payload.
#[derive(Debug, Clone, Deserialize)]
pub struct SubmitJobRequest {
    #[serde(default)]
    pub file_id: Option<String>,
    pub dag: DagGraph,
    #[serde(default)]
    pub input_text: Option<String>,
    #[serde(default)]
    pub params: Option<serde_json::Value>,
}

/// Query string parameters for `GET /api/v1/jobs?limit=50`.
#[derive(Debug, Clone, Default, Deserialize)]
pub struct ListQuery {
    pub limit: Option<usize>,
}

/// Platform-wide hybrid telemetry & cost-savings statistics (`ARCHITECTURE.md` Section 4.1.10).
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PlatformStats {
    pub total_jobs: u64,
    pub cached_jobs: u64,
    pub local_executions: u64,
    pub cloud_executions: u64,
    pub local_bytes_processed: u64,
    pub cloud_bytes_processed: u64,
    pub total_bytes_processed: u64,
    pub estimated_time_saved_ms: u64,
    pub estimated_cost_saved_eur: f64,
    pub local_zero_euro_ratio: f64,
    pub active_workers: usize,
    pub max_workers: usize,
    pub queue_depth: usize,
}

/// `POST /api/v1/stats/telemetry` payload reported by browser after a local `0 €` run.
#[derive(Debug, Clone, Deserialize)]
pub struct LocalTelemetryRequest {
    pub target: ExecutionTarget,
    #[serde(default)]
    pub bytes_processed: u64,
    #[serde(default)]
    pub elapsed_ms: u64,
    #[serde(default)]
    pub saved_eur: f64,
}

/// Tagged-union WebSocket telemetry protocol (`ARCHITECTURE.md` Section 4.2).
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "type", content = "payload")]
pub enum WsEvent {
    WelcomeSnapshot {
        stats: PlatformStats,
        recent_jobs: Vec<JobRecord>,
    },
    JobQueued {
        job_id: String,
        workflow_name: String,
        cache_key: String,
    },
    JobStarted {
        job_id: String,
        worker_id: usize,
    },
    NodeProgress {
        job_id: String,
        node_id: String,
        node_kind: NodeKind,
        label: String,
        status: String,
        progress_pct: u8,
        elapsed_ms: u64,
        throughput_mbps: f64,
        target: ExecutionTarget,
    },
    JobCompleted {
        job: JobRecord,
    },
    JobFailed {
        job_id: String,
        error: String,
    },
    StatsUpdated(PlatformStats),
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_ws_event_tagged_union_serialization_contract() {
        let stats = PlatformStats {
            total_jobs: 4,
            cached_jobs: 1,
            local_executions: 3,
            cloud_executions: 1,
            local_bytes_processed: 1024,
            cloud_bytes_processed: 512,
            total_bytes_processed: 1536,
            estimated_time_saved_ms: 420,
            estimated_cost_saved_eur: 0.05,
            local_zero_euro_ratio: 0.75,
            active_workers: 0,
            max_workers: 4,
            queue_depth: 0,
        };

        let welcome = WsEvent::WelcomeSnapshot {
            stats: stats.clone(),
            recent_jobs: vec![],
        };
        let welcome_val = serde_json::to_value(&welcome).unwrap();
        assert_eq!(welcome_val["type"], "WelcomeSnapshot");
        assert!(welcome_val["payload"]["recent_jobs"].is_array());
        assert_eq!(welcome_val["payload"]["stats"]["local_zero_euro_ratio"], 0.75);

        let updated = WsEvent::StatsUpdated(stats);
        let updated_val = serde_json::to_value(&updated).unwrap();
        assert_eq!(updated_val["type"], "StatsUpdated");
        assert_eq!(updated_val["payload"]["total_jobs"], 4);

        let progress = WsEvent::NodeProgress {
            job_id: "job_1".into(),
            node_id: "n-img-ai".into(),
            node_kind: NodeKind::AiBackgroundRemoval,
            label: "MODNet AI Cutout".into(),
            status: "Completed".into(),
            progress_pct: 60,
            elapsed_ms: 15,
            throughput_mbps: 42.5,
            target: ExecutionTarget::CloudRustWorker,
        };
        let prog_val = serde_json::to_value(&progress).unwrap();
        assert_eq!(prog_val["type"], "NodeProgress");
        assert_eq!(prog_val["payload"]["node_kind"], "AiBackgroundRemoval");
        assert_eq!(prog_val["payload"]["target"], "CloudRustWorker");
    }
}

