use crate::error::ApiError;
use crate::models::{
    DbFileRow, JobArtifact, JobRecord, JobStatus, LocalTelemetryRequest, PlatformStats,
    StoredFileRecord, WorkflowRecord,
};
use crate::presets::official_workflow_presets;
use alkyvo_core::DagGraph;
use chrono::{SecondsFormat, Utc};
use rusqlite::{params, Connection, OptionalExtension};
use std::path::Path;
use std::sync::Mutex;
use uuid::Uuid;

pub fn now_iso_utc() -> String {
    Utc::now().to_rfc3339_opts(SecondsFormat::Secs, true)
}

/// SQLite WAL persistence layer with separate serialized writer and concurrent WAL reader handles.
pub struct Database {
    writer: Mutex<Connection>,
    reader: Mutex<Connection>,
    wal_enabled: bool,
}

impl Database {
    pub fn open(db_path: &Path) -> Result<Self, ApiError> {
        let writer_conn = Connection::open(db_path)?;

        let journal_mode: String =
            writer_conn.query_row("PRAGMA journal_mode = WAL;", [], |row| row.get(0))?;
        let wal_enabled = journal_mode.eq_ignore_ascii_case("wal");

        writer_conn.execute_batch(
            "
            PRAGMA synchronous = NORMAL;
            PRAGMA foreign_keys = ON;
            PRAGMA busy_timeout = 5000;

            CREATE TABLE IF NOT EXISTS files (
                id TEXT PRIMARY KEY,
                blake3_hash TEXT NOT NULL,
                original_name TEXT NOT NULL,
                mime_type TEXT NOT NULL,
                size_bytes INTEGER NOT NULL,
                blob_path TEXT NOT NULL,
                created_at TEXT NOT NULL
            );
            CREATE INDEX IF NOT EXISTS idx_files_blake3_hash ON files(blake3_hash);
            CREATE INDEX IF NOT EXISTS idx_files_created_at ON files(created_at DESC);

            CREATE TABLE IF NOT EXISTS workflows (
                id TEXT PRIMARY KEY,
                name TEXT NOT NULL,
                description TEXT,
                dag_json TEXT NOT NULL,
                is_preset INTEGER NOT NULL DEFAULT 0,
                updated_at TEXT NOT NULL
            );

            CREATE TABLE IF NOT EXISTS jobs (
                id TEXT PRIMARY KEY,
                workflow_id TEXT NOT NULL,
                workflow_name TEXT NOT NULL,
                input_file_id TEXT,
                status TEXT NOT NULL,
                cache_key TEXT NOT NULL,
                progress_pct INTEGER NOT NULL,
                current_node_id TEXT,
                elapsed_ms INTEGER NOT NULL,
                throughput_mbps REAL NOT NULL,
                output_artifacts_json TEXT NOT NULL,
                result_json TEXT,
                error TEXT,
                created_at TEXT NOT NULL,
                completed_at TEXT
            );
            CREATE INDEX IF NOT EXISTS idx_jobs_created_at ON jobs(created_at DESC);
            CREATE INDEX IF NOT EXISTS idx_jobs_cache_key ON jobs(cache_key);

            CREATE TABLE IF NOT EXISTS artifact_cache (
                cache_key TEXT PRIMARY KEY,
                output_artifacts_json TEXT NOT NULL,
                result_json TEXT,
                created_at TEXT NOT NULL
            );

            CREATE TABLE IF NOT EXISTS platform_metrics (
                id INTEGER PRIMARY KEY CHECK (id = 1),
                local_executions INTEGER NOT NULL,
                cloud_executions INTEGER NOT NULL,
                cached_jobs INTEGER NOT NULL,
                local_bytes_processed INTEGER NOT NULL,
                cloud_bytes_processed INTEGER NOT NULL,
                estimated_time_saved_ms INTEGER NOT NULL,
                estimated_cost_saved_eur REAL NOT NULL
            );

            INSERT OR IGNORE INTO platform_metrics (
                id,
                local_executions,
                cloud_executions,
                cached_jobs,
                local_bytes_processed,
                cloud_bytes_processed,
                estimated_time_saved_ms,
                estimated_cost_saved_eur
            ) VALUES (1, 0, 0, 0, 0, 0, 0, 0.0);
            ",
        )?;

        // Mark any orphaned in-flight jobs from a previous process crash as Failed
        let startup_ts = now_iso_utc();
        writer_conn.execute(
            "UPDATE jobs
             SET status = 'Failed',
                 error = 'Server restarted while job was in flight',
                 completed_at = ?1
             WHERE status IN ('Queued', 'Running')",
            params![startup_ts],
        )?;

        // Seed the 3 official production workflow templates
        for preset in official_workflow_presets() {
            let dag_json = serde_json::to_string(&preset)
                .map_err(|e| ApiError::Internal(format!("Preset serialization error: {}", e)))?;
            writer_conn.execute(
                "INSERT OR IGNORE INTO workflows (id, name, description, dag_json, is_preset, updated_at)
                 VALUES (?1, ?2, ?3, ?4, 1, ?5)",
                params![
                    preset.id,
                    preset.name,
                    preset.description,
                    dag_json,
                    startup_ts
                ],
            )?;
        }

        let reader_conn = Connection::open(db_path)?;
        reader_conn.execute_batch(
            "
            PRAGMA synchronous = NORMAL;
            PRAGMA foreign_keys = ON;
            PRAGMA busy_timeout = 5000;
            PRAGMA query_only = ON;
            ",
        )?;

        Ok(Self {
            writer: Mutex::new(writer_conn),
            reader: Mutex::new(reader_conn),
            wal_enabled,
        })
    }

    pub fn is_wal_enabled(&self) -> bool {
        self.wal_enabled
    }

    /// Atomically checks whether `blake3_hash` already existed in `files`, inserts the file metadata
    /// row pointing to the shared content-addressable `blob_path`, and returns `StoredFileRecord`.
    pub fn insert_uploaded_file(
        &self,
        id: &str,
        blake3_hash: &str,
        original_name: &str,
        mime_type: &str,
        size_bytes: u64,
        blob_path: &str,
        created_at: &str,
    ) -> Result<StoredFileRecord, ApiError> {
        let conn = self
            .writer
            .lock()
            .map_err(|_| ApiError::Internal("Database writer mutex poisoned".to_string()))?;

        let already_exists: bool = conn.query_row(
            "SELECT EXISTS(SELECT 1 FROM files WHERE blake3_hash = ?1)",
            params![blake3_hash],
            |row| row.get(0),
        )?;

        conn.execute(
            "INSERT INTO files (id, blake3_hash, original_name, mime_type, size_bytes, blob_path, created_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
            params![
                id,
                blake3_hash,
                original_name,
                mime_type,
                size_bytes as i64,
                blob_path,
                created_at
            ],
        )?;

        Ok(StoredFileRecord {
            id: id.to_string(),
            blake3_hash: blake3_hash.to_string(),
            original_name: original_name.to_string(),
            mime_type: mime_type.to_string(),
            size_bytes,
            deduplicated: already_exists,
            download_url: format!("/api/v1/files/{}/download", id),
            created_at: created_at.to_string(),
        })
    }

    /// Inserts or reuses an existing content-addressable file record for server-generated artifacts.
    pub fn get_or_insert_artifact_file(
        &self,
        blake3_hash: &str,
        file_name: &str,
        mime_type: &str,
        size_bytes: u64,
        blob_path: &str,
    ) -> Result<String, ApiError> {
        let conn = self
            .writer
            .lock()
            .map_err(|_| ApiError::Internal("Database writer mutex poisoned".to_string()))?;

        let existing: Option<String> = conn
            .query_row(
                "SELECT id FROM files WHERE blake3_hash = ?1 AND original_name = ?2 LIMIT 1",
                params![blake3_hash, file_name],
                |row| row.get(0),
            )
            .optional()?;

        if let Some(existing_id) = existing {
            return Ok(existing_id);
        }

        let file_id = format!("file_{}", Uuid::new_v4().simple());
        let created_at = now_iso_utc();
        conn.execute(
            "INSERT INTO files (id, blake3_hash, original_name, mime_type, size_bytes, blob_path, created_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
            params![
                file_id,
                blake3_hash,
                file_name,
                mime_type,
                size_bytes as i64,
                blob_path,
                created_at
            ],
        )?;

        Ok(file_id)
    }

    pub fn get_file_row(&self, file_id: &str) -> Result<Option<DbFileRow>, ApiError> {
        let conn = self
            .reader
            .lock()
            .map_err(|_| ApiError::Internal("Database reader mutex poisoned".to_string()))?;

        let row = conn
            .query_row(
                "SELECT id, blake3_hash, original_name, mime_type, size_bytes, blob_path, created_at
                 FROM files
                 WHERE id = ?1",
                params![file_id],
                |r| {
                    let sz: i64 = r.get(4)?;
                    Ok(DbFileRow {
                        id: r.get(0)?,
                        blake3_hash: r.get(1)?,
                        original_name: r.get(2)?,
                        mime_type: r.get(3)?,
                        size_bytes: sz.max(0) as u64,
                        blob_path: r.get(5)?,
                        created_at: r.get(6)?,
                    })
                },
            )
            .optional()?;

        Ok(row)
    }

    pub fn list_files(&self, limit: usize) -> Result<Vec<StoredFileRecord>, ApiError> {
        let conn = self
            .reader
            .lock()
            .map_err(|_| ApiError::Internal("Database reader mutex poisoned".to_string()))?;

        let capped = limit.clamp(1, 500) as i64;
        let mut stmt = conn.prepare(
            "SELECT f.id,
                    f.blake3_hash,
                    f.original_name,
                    f.mime_type,
                    f.size_bytes,
                    f.blob_path,
                    f.created_at,
                    EXISTS(
                        SELECT 1 FROM files f2
                        WHERE f2.blake3_hash = f.blake3_hash AND f2.rowid < f.rowid
                    ) AS is_dup
             FROM files f
             ORDER BY f.rowid DESC
             LIMIT ?1",
        )?;

        let iter = stmt.query_map(params![capped], |r| {
            let sz: i64 = r.get(4)?;
            let is_dup: bool = r.get(7)?;
            let row = DbFileRow {
                id: r.get(0)?,
                blake3_hash: r.get(1)?,
                original_name: r.get(2)?,
                mime_type: r.get(3)?,
                size_bytes: sz.max(0) as u64,
                blob_path: r.get(5)?,
                created_at: r.get(6)?,
            };
            Ok(row.into_public(is_dup))
        })?;

        let mut out = Vec::new();
        for item in iter {
            out.push(item?);
        }
        Ok(out)
    }

    pub fn list_workflows(&self) -> Result<Vec<WorkflowRecord>, ApiError> {
        let conn = self
            .reader
            .lock()
            .map_err(|_| ApiError::Internal("Database reader mutex poisoned".to_string()))?;

        let mut stmt = conn.prepare(
            "SELECT id, name, description, dag_json, is_preset, updated_at
             FROM workflows
             ORDER BY is_preset DESC, rowid ASC",
        )?;

        let rows = stmt.query_map([], |r| {
            let dag_json: String = r.get(3)?;
            let is_preset_int: i64 = r.get(4)?;
            let updated_at: String = r.get(5)?;
            Ok((dag_json, is_preset_int != 0, updated_at))
        })?;

        let mut out = Vec::new();
        for item in rows {
            let (dag_json, is_preset, updated_at) = item?;
            if let Ok(dag) = serde_json::from_str::<DagGraph>(&dag_json) {
                out.push(WorkflowRecord {
                    dag,
                    is_preset,
                    updated_at,
                });
            }
        }
        Ok(out)
    }

    pub fn get_workflow(&self, id: &str) -> Result<Option<WorkflowRecord>, ApiError> {
        let conn = self
            .reader
            .lock()
            .map_err(|_| ApiError::Internal("Database reader mutex poisoned".to_string()))?;

        let found = conn
            .query_row(
                "SELECT dag_json, is_preset, updated_at FROM workflows WHERE id = ?1",
                params![id],
                |r| {
                    let dag_json: String = r.get(0)?;
                    let is_preset_int: i64 = r.get(1)?;
                    let updated_at: String = r.get(2)?;
                    Ok((dag_json, is_preset_int != 0, updated_at))
                },
            )
            .optional()?;

        match found {
            Some((dag_json, is_preset, updated_at)) => {
                let dag: DagGraph = serde_json::from_str(&dag_json).map_err(|e| {
                    ApiError::Internal(format!("Corrupt stored workflow JSON: {}", e))
                })?;
                Ok(Some(WorkflowRecord {
                    dag,
                    is_preset,
                    updated_at,
                }))
            }
            None => Ok(None),
        }
    }

    pub fn upsert_workflow(&self, mut dag: DagGraph) -> Result<WorkflowRecord, ApiError> {
        if dag.id.trim().is_empty() {
            dag.id = format!("wf-{}", Uuid::new_v4().simple());
        }
        if dag.name.trim().is_empty() {
            dag.name = "Untitled Alkyvo Workflow".to_string();
        }

        let dag_json = serde_json::to_string(&dag)
            .map_err(|e| ApiError::BadRequest(format!("Invalid workflow JSON: {}", e)))?;
        let updated_at = now_iso_utc();

        let conn = self
            .writer
            .lock()
            .map_err(|_| ApiError::Internal("Database writer mutex poisoned".to_string()))?;

        let existing_preset: Option<i64> = conn
            .query_row(
                "SELECT is_preset FROM workflows WHERE id = ?1",
                params![dag.id],
                |r| r.get(0),
            )
            .optional()?;

        let is_preset_int = existing_preset.unwrap_or(0);

        conn.execute(
            "INSERT INTO workflows (id, name, description, dag_json, is_preset, updated_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6)
             ON CONFLICT(id) DO UPDATE SET
                 name = excluded.name,
                 description = excluded.description,
                 dag_json = excluded.dag_json,
                 updated_at = excluded.updated_at",
            params![
                dag.id,
                dag.name,
                dag.description,
                dag_json,
                is_preset_int,
                updated_at
            ],
        )?;

        Ok(WorkflowRecord {
            dag,
            is_preset: is_preset_int != 0,
            updated_at,
        })
    }

    pub fn delete_workflow(&self, id: &str) -> Result<bool, ApiError> {
        let conn = self
            .writer
            .lock()
            .map_err(|_| ApiError::Internal("Database writer mutex poisoned".to_string()))?;

        let preset_flag: Option<i64> = conn
            .query_row(
                "SELECT is_preset FROM workflows WHERE id = ?1",
                params![id],
                |r| r.get(0),
            )
            .optional()?;

        match preset_flag {
            None => Ok(false),
            Some(1) => Err(ApiError::BadRequest(format!(
                "Official preset workflow '{}' cannot be deleted",
                id
            ))),
            Some(_) => {
                let changed = conn.execute("DELETE FROM workflows WHERE id = ?1", params![id])?;
                Ok(changed > 0)
            }
        }
    }

    /// Looks up a deterministic BLAKE3 cache entry and verifies all referenced output artifact files
    /// still exist in SQLite and on disk.
    pub fn lookup_artifact_cache(
        &self,
        cache_key: &str,
    ) -> Result<Option<(Vec<JobArtifact>, Option<serde_json::Value>)>, ApiError> {
        let conn = self
            .reader
            .lock()
            .map_err(|_| ApiError::Internal("Database reader mutex poisoned".to_string()))?;

        let row: Option<(String, Option<String>)> = conn
            .query_row(
                "SELECT output_artifacts_json, result_json
                 FROM artifact_cache
                 WHERE cache_key = ?1",
                params![cache_key],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .optional()?;

        let Some((artifacts_str, result_str)) = row else {
            return Ok(None);
        };

        let artifacts: Vec<JobArtifact> = match serde_json::from_str(&artifacts_str) {
            Ok(a) => a,
            Err(_) => return Ok(None),
        };

        // Ensure every referenced artifact file still exists on disk
        for art in &artifacts {
            let blob_opt: Option<String> = conn
                .query_row(
                    "SELECT blob_path FROM files WHERE id = ?1",
                    params![art.file_id],
                    |r| r.get(0),
                )
                .optional()?;
            let Some(blob_path) = blob_opt else {
                return Ok(None);
            };
            if !Path::new(&blob_path).exists() {
                return Ok(None);
            }
        }

        let result_val: Option<serde_json::Value> = match result_str {
            Some(s) if !s.is_empty() => serde_json::from_str(&s).ok(),
            _ => None,
        };

        Ok(Some((artifacts, result_val)))
    }

    pub fn save_artifact_cache(
        &self,
        cache_key: &str,
        artifacts: &[JobArtifact],
        result_json: &Option<serde_json::Value>,
    ) -> Result<(), ApiError> {
        let artifacts_str = serde_json::to_string(artifacts)
            .map_err(|e| ApiError::Internal(format!("Artifact serialize error: {}", e)))?;
        let result_str = match result_json {
            Some(v) => Some(
                serde_json::to_string(v)
                    .map_err(|e| ApiError::Internal(format!("Result serialize error: {}", e)))?,
            ),
            None => None,
        };
        let created_at = now_iso_utc();

        let conn = self
            .writer
            .lock()
            .map_err(|_| ApiError::Internal("Database writer mutex poisoned".to_string()))?;

        conn.execute(
            "INSERT INTO artifact_cache (cache_key, output_artifacts_json, result_json, created_at)
             VALUES (?1, ?2, ?3, ?4)
             ON CONFLICT(cache_key) DO UPDATE SET
                 output_artifacts_json = excluded.output_artifacts_json,
                 result_json = excluded.result_json,
                 created_at = excluded.created_at",
            params![cache_key, artifacts_str, result_str, created_at],
        )?;

        Ok(())
    }

    pub fn insert_job(&self, job: &JobRecord) -> Result<(), ApiError> {
        let artifacts_str = serde_json::to_string(&job.output_artifacts)
            .map_err(|e| ApiError::Internal(format!("Artifact serialize error: {}", e)))?;
        let result_str = match &job.result_json {
            Some(v) => Some(
                serde_json::to_string(v)
                    .map_err(|e| ApiError::Internal(format!("Result serialize error: {}", e)))?,
            ),
            None => None,
        };

        let conn = self
            .writer
            .lock()
            .map_err(|_| ApiError::Internal("Database writer mutex poisoned".to_string()))?;

        conn.execute(
            "INSERT INTO jobs (
                id, workflow_id, workflow_name, input_file_id, status, cache_key,
                progress_pct, current_node_id, elapsed_ms, throughput_mbps,
                output_artifacts_json, result_json, error, created_at, completed_at
            ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15)",
            params![
                job.id,
                job.workflow_id,
                job.workflow_name,
                job.input_file_id,
                job.status.as_str(),
                job.cache_key,
                job.progress_pct as i64,
                job.current_node_id,
                job.elapsed_ms as i64,
                job.throughput_mbps,
                artifacts_str,
                result_str,
                job.error,
                job.created_at,
                job.completed_at
            ],
        )?;

        Ok(())
    }

    pub fn delete_job(&self, job_id: &str) -> Result<(), ApiError> {
        let conn = self
            .writer
            .lock()
            .map_err(|_| ApiError::Internal("Database writer mutex poisoned".to_string()))?;
        conn.execute("DELETE FROM jobs WHERE id = ?1", params![job_id])?;
        Ok(())
    }

    pub fn update_job_progress(
        &self,
        job_id: &str,
        status: JobStatus,
        progress_pct: u8,
        current_node_id: Option<&str>,
        elapsed_ms: u64,
        throughput_mbps: f64,
    ) -> Result<(), ApiError> {
        let conn = self
            .writer
            .lock()
            .map_err(|_| ApiError::Internal("Database writer mutex poisoned".to_string()))?;

        conn.execute(
            "UPDATE jobs
             SET status = ?2,
                 progress_pct = ?3,
                 current_node_id = ?4,
                 elapsed_ms = ?5,
                 throughput_mbps = ?6
             WHERE id = ?1",
            params![
                job_id,
                status.as_str(),
                progress_pct as i64,
                current_node_id,
                elapsed_ms as i64,
                throughput_mbps
            ],
        )?;
        Ok(())
    }

    pub fn complete_job(
        &self,
        job_id: &str,
        status: JobStatus,
        elapsed_ms: u64,
        throughput_mbps: f64,
        artifacts: &[JobArtifact],
        result_json: &Option<serde_json::Value>,
        completed_at: &str,
    ) -> Result<JobRecord, ApiError> {
        let artifacts_str = serde_json::to_string(artifacts)
            .map_err(|e| ApiError::Internal(format!("Artifact serialize error: {}", e)))?;
        let result_str = match result_json {
            Some(v) => Some(
                serde_json::to_string(v)
                    .map_err(|e| ApiError::Internal(format!("Result serialize error: {}", e)))?,
            ),
            None => None,
        };

        {
            let conn = self
                .writer
                .lock()
                .map_err(|_| ApiError::Internal("Database writer mutex poisoned".to_string()))?;

            conn.execute(
                "UPDATE jobs
                 SET status = ?2,
                     progress_pct = 100,
                     current_node_id = NULL,
                     elapsed_ms = ?3,
                     throughput_mbps = ?4,
                     output_artifacts_json = ?5,
                     result_json = ?6,
                     error = NULL,
                     completed_at = ?7
                 WHERE id = ?1",
                params![
                    job_id,
                    status.as_str(),
                    elapsed_ms as i64,
                    throughput_mbps,
                    artifacts_str,
                    result_str,
                    completed_at
                ],
            )?;
        }

        self.get_job(job_id)?
            .ok_or_else(|| ApiError::NotFound(format!("Job '{}' not found after update", job_id)))
    }

    pub fn fail_job(
        &self,
        job_id: &str,
        elapsed_ms: u64,
        error_msg: &str,
        completed_at: &str,
    ) -> Result<(), ApiError> {
        let conn = self
            .writer
            .lock()
            .map_err(|_| ApiError::Internal("Database writer mutex poisoned".to_string()))?;

        conn.execute(
            "UPDATE jobs
             SET status = 'Failed',
                 current_node_id = NULL,
                 elapsed_ms = ?2,
                 error = ?3,
                 completed_at = ?4
             WHERE id = ?1",
            params![job_id, elapsed_ms as i64, error_msg, completed_at],
        )?;
        Ok(())
    }

    pub fn get_job(&self, job_id: &str) -> Result<Option<JobRecord>, ApiError> {
        let conn = self
            .reader
            .lock()
            .map_err(|_| ApiError::Internal("Database reader mutex poisoned".to_string()))?;

        let rec = conn
            .query_row(
                "SELECT id, workflow_id, workflow_name, input_file_id, status, cache_key,
                        progress_pct, current_node_id, elapsed_ms, throughput_mbps,
                        output_artifacts_json, result_json, error, created_at, completed_at
                 FROM jobs
                 WHERE id = ?1",
                params![job_id],
                Self::map_job_row,
            )
            .optional()?;

        Ok(rec)
    }

    pub fn list_jobs(&self, limit: usize) -> Result<Vec<JobRecord>, ApiError> {
        let conn = self
            .reader
            .lock()
            .map_err(|_| ApiError::Internal("Database reader mutex poisoned".to_string()))?;

        let capped = limit.clamp(1, 500) as i64;
        let mut stmt = conn.prepare(
            "SELECT id, workflow_id, workflow_name, input_file_id, status, cache_key,
                    progress_pct, current_node_id, elapsed_ms, throughput_mbps,
                    output_artifacts_json, result_json, error, created_at, completed_at
             FROM jobs
             ORDER BY rowid DESC
             LIMIT ?1",
        )?;

        let iter = stmt.query_map(params![capped], Self::map_job_row)?;
        let mut out = Vec::new();
        for item in iter {
            out.push(item?);
        }
        Ok(out)
    }

    fn map_job_row(r: &rusqlite::Row<'_>) -> rusqlite::Result<JobRecord> {
        let status_str: String = r.get(4)?;
        let pct_i64: i64 = r.get(6)?;
        let elapsed_i64: i64 = r.get(8)?;
        let artifacts_str: String = r.get(10)?;
        let result_opt: Option<String> = r.get(11)?;

        let output_artifacts: Vec<JobArtifact> =
            serde_json::from_str(&artifacts_str).unwrap_or_default();
        let result_json: Option<serde_json::Value> = result_opt
            .filter(|s| !s.is_empty())
            .and_then(|s| serde_json::from_str(&s).ok());

        Ok(JobRecord {
            id: r.get(0)?,
            workflow_id: r.get(1)?,
            workflow_name: r.get(2)?,
            input_file_id: r.get(3)?,
            status: JobStatus::from_db_str(&status_str),
            cache_key: r.get(5)?,
            progress_pct: pct_i64.clamp(0, 100) as u8,
            current_node_id: r.get(7)?,
            elapsed_ms: elapsed_i64.max(0) as u64,
            throughput_mbps: r.get(9)?,
            output_artifacts,
            result_json,
            error: r.get(12)?,
            created_at: r.get(13)?,
            completed_at: r.get(14)?,
        })
    }

    pub fn record_local_telemetry(&self, req: &LocalTelemetryRequest) -> Result<(), ApiError> {
        let conn = self
            .writer
            .lock()
            .map_err(|_| ApiError::Internal("Database writer mutex poisoned".to_string()))?;

        let saved_eur = if req.saved_eur.is_finite() && req.saved_eur > 0.0 {
            req.saved_eur
        } else {
            0.0
        };

        if req.target.is_local() {
            conn.execute(
                "UPDATE platform_metrics
                 SET local_executions = local_executions + 1,
                     local_bytes_processed = local_bytes_processed + ?1,
                     estimated_time_saved_ms = estimated_time_saved_ms + ?2,
                     estimated_cost_saved_eur = estimated_cost_saved_eur + ?3
                 WHERE id = 1",
                params![req.bytes_processed as i64, req.elapsed_ms as i64, saved_eur],
            )?;
        } else {
            conn.execute(
                "UPDATE platform_metrics
                 SET cloud_executions = cloud_executions + 1,
                     cloud_bytes_processed = cloud_bytes_processed + ?1
                 WHERE id = 1",
                params![req.bytes_processed as i64],
            )?;
        }

        Ok(())
    }

    pub fn record_cloud_execution(
        &self,
        bytes_processed: u64,
        is_cache_hit: bool,
        saved_time_ms: u64,
        saved_cost_eur: f64,
    ) -> Result<(), ApiError> {
        let conn = self
            .writer
            .lock()
            .map_err(|_| ApiError::Internal("Database writer mutex poisoned".to_string()))?;

        let cache_inc: i64 = if is_cache_hit { 1 } else { 0 };
        let cost_inc = if saved_cost_eur.is_finite() && saved_cost_eur > 0.0 {
            saved_cost_eur
        } else {
            0.0
        };

        conn.execute(
            "UPDATE platform_metrics
             SET cloud_executions = cloud_executions + 1,
                 cached_jobs = cached_jobs + ?1,
                 cloud_bytes_processed = cloud_bytes_processed + ?2,
                 estimated_time_saved_ms = estimated_time_saved_ms + ?3,
                 estimated_cost_saved_eur = estimated_cost_saved_eur + ?4
             WHERE id = 1",
            params![
                cache_inc,
                bytes_processed as i64,
                saved_time_ms as i64,
                cost_inc
            ],
        )?;

        Ok(())
    }

    pub fn get_platform_stats(
        &self,
        active_workers: usize,
        max_workers: usize,
        queue_depth: usize,
    ) -> Result<PlatformStats, ApiError> {
        let conn = self
            .reader
            .lock()
            .map_err(|_| ApiError::Internal("Database reader mutex poisoned".to_string()))?;

        let (
            local_executions,
            cloud_executions,
            cached_jobs,
            local_bytes_processed,
            cloud_bytes_processed,
            estimated_time_saved_ms,
            estimated_cost_saved_eur,
        ): (i64, i64, i64, i64, i64, i64, f64) = conn.query_row(
            "SELECT local_executions,
                    cloud_executions,
                    cached_jobs,
                    local_bytes_processed,
                    cloud_bytes_processed,
                    estimated_time_saved_ms,
                    estimated_cost_saved_eur
             FROM platform_metrics
             WHERE id = 1",
            [],
            |r| {
                Ok((
                    r.get(0)?,
                    r.get(1)?,
                    r.get(2)?,
                    r.get(3)?,
                    r.get(4)?,
                    r.get(5)?,
                    r.get(6)?,
                ))
            },
        )?;

        let local_exec = local_executions.max(0) as u64;
        let cloud_exec = cloud_executions.max(0) as u64;
        let total_jobs = local_exec + cloud_exec;
        let local_bytes = local_bytes_processed.max(0) as u64;
        let cloud_bytes = cloud_bytes_processed.max(0) as u64;
        let total_bytes_processed = local_bytes + cloud_bytes;

        let local_zero_euro_ratio = if total_jobs > 0 {
            ((local_exec as f64 / total_jobs as f64) * 10_000.0).round() / 10_000.0
        } else {
            0.0
        };

        let rounded_eur = (estimated_cost_saved_eur.max(0.0) * 1_000_000.0).round() / 1_000_000.0;

        Ok(PlatformStats {
            total_jobs,
            cached_jobs: cached_jobs.max(0) as u64,
            local_executions: local_exec,
            cloud_executions: cloud_exec,
            local_bytes_processed: local_bytes,
            cloud_bytes_processed: cloud_bytes,
            total_bytes_processed,
            estimated_time_saved_ms: estimated_time_saved_ms.max(0) as u64,
            estimated_cost_saved_eur: rounded_eur,
            local_zero_euro_ratio,
            active_workers,
            max_workers,
            queue_depth,
        })
    }
}
