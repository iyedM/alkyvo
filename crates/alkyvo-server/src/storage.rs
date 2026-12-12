use crate::db::now_iso_utc;
use crate::error::ApiError;
use crate::models::{JobArtifact, StoredFileRecord};
use crate::AppState;
use alkyvo_core::{blake3_hash_bytes, StreamingHasher};
use axum::extract::Multipart;
use std::path::Path;
use tokio::io::{AsyncWriteExt, BufWriter};
use uuid::Uuid;

/// 512 MB hard streaming upload budget.
pub const MAX_UPLOAD_BYTES: u64 = 512 * 1024 * 1024;

/// Sanitizes an untrusted client filename while preserving human-readable stem and extension.
pub fn sanitize_filename(raw: &str) -> String {
    let base = raw
        .rsplit(['/', '\\'])
        .next()
        .unwrap_or(raw)
        .trim();

    let cleaned: String = base
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || matches!(c, '.' | '-' | '_' | ' ') {
                c
            } else {
                '_'
            }
        })
        .collect();

    let trimmed = cleaned.trim().trim_matches('.');
    if trimmed.is_empty() {
        "upload.bin".to_string()
    } else {
        trimmed.chars().take(180).collect()
    }
}

/// Sanitizes filename for HTTP `Content-Disposition` quotes.
pub fn sanitize_disposition_filename(raw: &str) -> String {
    sanitize_filename(raw).replace('"', "_")
}

/// Infers accurate MIME type from magic header bytes, provided content-type, and file extension.
pub fn infer_mime_type(provided: Option<&str>, file_name: &str, magic: &[u8]) -> String {
    if magic.len() >= 12 {
        if &magic[0..4] == b"\x89PNG" {
            return "image/png".to_string();
        }
        if &magic[0..2] == b"\xFF\xD8" {
            return "image/jpeg".to_string();
        }
        if &magic[0..4] == b"RIFF" && &magic[8..12] == b"WEBP" {
            return "image/webp".to_string();
        }
        if &magic[0..4] == b"RIFF" && &magic[8..12] == b"WAVE" {
            return "audio/wav".to_string();
        }
    }
    if magic.len() >= 5 && &magic[0..5] == b"%PDF-" {
        return "application/pdf".to_string();
    }

    if let Some(ct) = provided {
        let clean = ct.split(';').next().unwrap_or(ct).trim().to_ascii_lowercase();
        if !clean.is_empty() && clean != "application/octet-stream" {
            return clean;
        }
    }

    let lower = file_name.to_ascii_lowercase();
    if lower.ends_with(".png") {
        "image/png".to_string()
    } else if lower.ends_with(".jpg") || lower.ends_with(".jpeg") {
        "image/jpeg".to_string()
    } else if lower.ends_with(".webp") {
        "image/webp".to_string()
    } else if lower.ends_with(".wav") {
        "audio/wav".to_string()
    } else if lower.ends_with(".mp3") {
        "audio/mpeg".to_string()
    } else if lower.ends_with(".ogg") {
        "audio/ogg".to_string()
    } else if lower.ends_with(".webm") {
        "audio/webm".to_string()
    } else if lower.ends_with(".pdf") {
        "application/pdf".to_string()
    } else if lower.ends_with(".srt") {
        "application/x-subrip".to_string()
    } else if lower.ends_with(".vtt") {
        "text/vtt".to_string()
    } else if lower.ends_with(".json") {
        "application/json".to_string()
    } else if lower.ends_with(".csv") {
        "text/csv".to_string()
    } else if lower.ends_with(".md") {
        "text/markdown".to_string()
    } else if lower.ends_with(".txt") {
        "text/plain".to_string()
    } else {
        "application/octet-stream".to_string()
    }
}

/// Streams a `multipart/form-data` upload chunk-by-chunk directly to `<data_dir>/storage/tmp/upload-<uuid>`
/// with O(1) RAM usage, computes incremental `BLAKE3` via `StreamingHasher`, and atomically deduplicates
/// into `<data_dir>/storage/blobs/<blake3_hash>`.
pub async fn ingest_multipart_upload(
    state: &AppState,
    mut multipart: Multipart,
) -> Result<StoredFileRecord, ApiError> {
    while let Some(mut field) = multipart.next_field().await? {
        let field_name = field.name().unwrap_or("").to_string();
        let has_filename = field.file_name().is_some();
        if field_name != "file" && !has_filename {
            continue;
        }

        let original_name = sanitize_filename(field.file_name().unwrap_or("upload.bin"));
        let provided_mime = field.content_type().map(|s| s.to_string());

        let tmp_path = state
            .config
            .storage_tmp_dir()
            .join(format!("upload-{}", Uuid::new_v4()));

        let tmp_file = tokio::fs::File::create(&tmp_path).await?;
        let mut writer = BufWriter::with_capacity(64 * 1024, tmp_file);
        let mut hasher = StreamingHasher::new();
        let mut size_bytes: u64 = 0;
        let mut magic_prefix: Vec<u8> = Vec::with_capacity(16);

        let stream_res: Result<(), ApiError> = async {
            while let Some(chunk) = field.chunk().await? {
                if chunk.is_empty() {
                    continue;
                }
                size_bytes = size_bytes.saturating_add(chunk.len() as u64);
                if size_bytes > MAX_UPLOAD_BYTES {
                    return Err(ApiError::PayloadTooLarge(
                        "Uploaded file exceeds 512 MB limit".to_string(),
                    ));
                }
                if magic_prefix.len() < 16 {
                    let take = (16 - magic_prefix.len()).min(chunk.len());
                    magic_prefix.extend_from_slice(&chunk[..take]);
                }
                hasher.update(&chunk);
                writer.write_all(&chunk).await?;
            }
            writer.flush().await?;
            Ok(())
        }
        .await;

        drop(writer);

        if let Err(err) = stream_res {
            let _ = tokio::fs::remove_file(&tmp_path).await;
            return Err(err);
        }

        if size_bytes == 0 {
            let _ = tokio::fs::remove_file(&tmp_path).await;
            return Err(ApiError::BadRequest(
                "Uploaded file cannot be empty (0 bytes)".to_string(),
            ));
        }

        let blake3_hash = hasher.finalize();
        let mime_type = infer_mime_type(provided_mime.as_deref(), &original_name, &magic_prefix);
        let blob_path = state.config.storage_blobs_dir().join(&blake3_hash);

        move_or_dedup_temp_file(&tmp_path, &blob_path).await?;

        let file_id = format!("file_{}", Uuid::new_v4().simple());
        let created_at = now_iso_utc();
        let blob_path_str = blob_path.to_string_lossy().to_string();

        return state.db.insert_uploaded_file(
            &file_id,
            &blake3_hash,
            &original_name,
            &mime_type,
            size_bytes,
            &blob_path_str,
            &created_at,
        );
    }

    Err(ApiError::BadRequest(
        "Missing multipart 'file' field in upload request".to_string(),
    ))
}

/// Atomically persists generated binary artifact bytes into content-addressable blob storage
/// and registers a downloadable `JobArtifact`.
pub async fn persist_generated_artifact(
    state: &AppState,
    label: &str,
    file_name: &str,
    mime_type: &str,
    bytes: &[u8],
) -> Result<JobArtifact, ApiError> {
    let clean_name = sanitize_filename(file_name);
    let blake3_hash = blake3_hash_bytes(bytes);
    let blob_path = state.config.storage_blobs_dir().join(&blake3_hash);

    if !tokio::fs::try_exists(&blob_path).await.unwrap_or(false) {
        let tmp_path = state
            .config
            .storage_tmp_dir()
            .join(format!("artifact-{}", Uuid::new_v4()));
        tokio::fs::write(&tmp_path, bytes).await?;
        move_or_dedup_temp_file(&tmp_path, &blob_path).await?;
    }

    let blob_path_str = blob_path.to_string_lossy().to_string();
    let file_id = state.db.get_or_insert_artifact_file(
        &blake3_hash,
        &clean_name,
        mime_type,
        bytes.len() as u64,
        &blob_path_str,
    )?;

    Ok(JobArtifact {
        label: label.to_string(),
        mime_type: mime_type.to_string(),
        download_url: format!("/api/v1/files/{}/download", file_id),
        file_id,
        size_bytes: bytes.len() as u64,
    })
}

async fn move_or_dedup_temp_file(tmp_path: &Path, blob_path: &Path) -> Result<(), ApiError> {
    if tokio::fs::try_exists(blob_path).await.unwrap_or(false) {
        let _ = tokio::fs::remove_file(tmp_path).await;
        return Ok(());
    }

    match tokio::fs::rename(tmp_path, blob_path).await {
        Ok(()) => Ok(()),
        Err(_) => {
            if tokio::fs::try_exists(blob_path).await.unwrap_or(false) {
                let _ = tokio::fs::remove_file(tmp_path).await;
                return Ok(());
            }
            tokio::fs::copy(tmp_path, blob_path).await?;
            let _ = tokio::fs::remove_file(tmp_path).await;
            Ok(())
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_filename_sanitization_and_mime_inference() {
        assert_eq!(sanitize_filename("../../etc/passwd"), "passwd");
        assert_eq!(sanitize_filename("my Studio clip (final).wav"), "my Studio clip _final_.wav");
        assert_eq!(sanitize_filename("..."), "upload.bin");

        assert_eq!(
            infer_mime_type(None, "unknown.bin", b"\x89PNG\r\n\x1a\n\x00\x00\x00\r"),
            "image/png"
        );
        assert_eq!(
            infer_mime_type(Some("application/octet-stream"), "doc.bin", b"%PDF-1.4\n"),
            "application/pdf"
        );
        assert_eq!(
            infer_mime_type(None, "audio.bin", b"RIFF\x24\x00\x00\x00WAVE"),
            "audio/wav"
        );
        assert_eq!(
            infer_mime_type(None, "captions.vtt", b"WEBVTT"),
            "text/vtt"
        );
    }
}

