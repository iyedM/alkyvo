use alkyvo_core::blake3_hash_bytes;
use alkyvo_server::config::ServerConfig;
use alkyvo_server::models::{JobRecord, JobStatus, PlatformStats, StoredFileRecord, WsEvent};
use alkyvo_server::{build_router, AppState};
use serde_json::{json, Value};
use std::path::PathBuf;
use std::time::Duration;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};
use uuid::Uuid;

struct TestServer {
    base_url: String,
    port: u16,
    data_dir: PathBuf,
    state: AppState,
    shutdown_tx: Option<tokio::sync::oneshot::Sender<()>>,
}

impl TestServer {
    async fn start(max_workers: usize, queue_capacity: usize) -> Self {
        let data_dir = std::env::temp_dir().join(format!("alkyvo-server-test-{}", Uuid::new_v4()));
        let config = ServerConfig {
            port: 0,
            data_dir: data_dir.clone(),
            max_workers,
            queue_capacity,
            ollama_url: None,
            ai_endpoint: None,
        };

        let state = AppState::init(config).expect("AppState::init failed");
        let app = build_router(state.clone());
        let listener = TcpListener::bind("127.0.0.1:0")
            .await
            .expect("bind test listener");
        let port = listener.local_addr().unwrap().port();
        let base_url = format!("http://127.0.0.1:{}", port);

        let (shutdown_tx, shutdown_rx) = tokio::sync::oneshot::channel::<()>();
        tokio::spawn(async move {
            let _ = axum::serve(listener, app)
                .with_graceful_shutdown(async {
                    let _ = shutdown_rx.await;
                })
                .await;
        });

        Self {
            base_url,
            port,
            data_dir,
            state,
            shutdown_tx: Some(shutdown_tx),
        }
    }
}

impl Drop for TestServer {
    fn drop(&mut self) {
        if let Some(tx) = self.shutdown_tx.take() {
            let _ = tx.send(());
        }
        let _ = std::fs::remove_dir_all(&self.data_dir);
    }
}

fn build_multipart_body(boundary: &str, filename: &str, mime: &str, data: &[u8]) -> Vec<u8> {
    let mut body = Vec::with_capacity(data.len() + 256);
    body.extend_from_slice(
        format!(
            "--{boundary}\r\nContent-Disposition: form-data; name=\"file\"; filename=\"{filename}\"\r\nContent-Type: {mime}\r\n\r\n"
        )
        .as_bytes(),
    );
    body.extend_from_slice(data);
    body.extend_from_slice(format!("\r\n--{boundary}--\r\n").as_bytes());
    body
}

/// Generates a real 120x90 PNG image with a dark slate border and bright cyan/orange center subject.
fn make_real_png() -> Vec<u8> {
    let (w, h) = (120u32, 90u32);
    let mut rgba = vec![0u8; (w * h * 4) as usize];
    for y in 0..h {
        for x in 0..w {
            let idx = ((y * w + x) * 4) as usize;
            let in_subject = x >= 32 && x < 88 && y >= 22 && y < 68;
            if in_subject {
                rgba[idx] = 240;
                rgba[idx + 1] = 85;
                rgba[idx + 2] = 40;
                rgba[idx + 3] = 255;
            } else {
                rgba[idx] = 20;
                rgba[idx + 1] = 28;
                rgba[idx + 2] = 44;
                rgba[idx + 3] = 255;
            }
        }
    }

    // Encode via alkyvo_core::process_image_bytes? We need an initial valid BMP/PNG or construct valid uncompressed PNG:
    // Let's build a valid RFC-2083 PNG with uncompressed zlib store blocks so zero extra crates are needed!
    let mut raw_scanlines = Vec::with_capacity(((w * 4 + 1) * h) as usize);
    for y in 0..h {
        raw_scanlines.push(0u8); // Filter None
        let start = (y * w * 4) as usize;
        raw_scanlines.extend_from_slice(&rgba[start..start + (w * 4) as usize]);
    }

    let zlib_data = zlib_store_uncompressed(&raw_scanlines);
    let mut png = Vec::new();
    png.extend_from_slice(b"\x89PNG\r\n\x1a\n");

    let mut ihdr = Vec::with_capacity(13);
    ihdr.extend_from_slice(&w.to_be_bytes());
    ihdr.extend_from_slice(&h.to_be_bytes());
    ihdr.extend_from_slice(&[8, 6, 0, 0, 0]); // 8-bit RGBA
    write_png_chunk(&mut png, b"IHDR", &ihdr);
    write_png_chunk(&mut png, b"IDAT", &zlib_data);
    write_png_chunk(&mut png, b"IEND", &[]);
    png
}

fn zlib_store_uncompressed(data: &[u8]) -> Vec<u8> {
    let mut out = Vec::with_capacity(data.len() + (data.len() / 65535 + 1) * 5 + 6);
    out.extend_from_slice(&[0x78, 0x01]); // zlib header (CMF/FLG)

    let chunks: Vec<&[u8]> = if data.is_empty() {
        vec![&[]]
    } else {
        data.chunks(65535).collect()
    };

    for (idx, chunk) in chunks.iter().enumerate() {
        let is_last = idx + 1 == chunks.len();
        out.push(if is_last { 0x01 } else { 0x00 });
        let len = chunk.len() as u16;
        let nlen = !len;
        out.extend_from_slice(&len.to_le_bytes());
        out.extend_from_slice(&nlen.to_le_bytes());
        out.extend_from_slice(chunk);
    }

    // Adler-32 checksum
    let mut s1: u32 = 1;
    let mut s2: u32 = 0;
    for &b in data {
        s1 = (s1 + b as u32) % 65521;
        s2 = (s2 + s1) % 65521;
    }
    let adler = (s2 << 16) | s1;
    out.extend_from_slice(&adler.to_be_bytes());
    out
}

fn write_png_chunk(out: &mut Vec<u8>, chunk_type: &[u8; 4], payload: &[u8]) {
    out.extend_from_slice(&(payload.len() as u32).to_be_bytes());
    out.extend_from_slice(chunk_type);
    out.extend_from_slice(payload);

    let mut crc: u32 = 0xFFFF_FFFF;
    for &b in chunk_type.iter().chain(payload.iter()) {
        crc ^= b as u32;
        for _ in 0..8 {
            if crc & 1 != 0 {
                crc = (crc >> 1) ^ 0xEDB8_8320;
            } else {
                crc >>= 1;
            }
        }
    }
    out.extend_from_slice(&(!crc).to_be_bytes());
}

/// Generates a real 16 kHz mono 16-bit PCM WAV file with two distinct speech-cadence bursts.
fn make_real_wav() -> Vec<u8> {
    let sample_rate = 16_000u32;
    let total_frames = 32_000usize; // 2.0 seconds
    let data_size = (total_frames * 2) as u32;
    let mut wav = Vec::with_capacity(44 + data_size as usize);

    wav.extend_from_slice(b"RIFF");
    wav.extend_from_slice(&(36 + data_size).to_le_bytes());
    wav.extend_from_slice(b"WAVEfmt ");
    wav.extend_from_slice(&16u32.to_le_bytes());
    wav.extend_from_slice(&1u16.to_le_bytes()); // PCM
    wav.extend_from_slice(&1u16.to_le_bytes()); // Mono
    wav.extend_from_slice(&sample_rate.to_le_bytes());
    wav.extend_from_slice(&(sample_rate * 2).to_le_bytes());
    wav.extend_from_slice(&2u16.to_le_bytes());
    wav.extend_from_slice(&16u16.to_le_bytes());
    wav.extend_from_slice(b"data");
    wav.extend_from_slice(&data_size.to_le_bytes());

    for i in 0..total_frames {
        let t = i as f32 / sample_rate as f32;
        let active = (0.15..0.75).contains(&t) || (1.10..1.75).contains(&t);
        let sample = if active {
            ((2.0 * std::f32::consts::PI * 220.0 * t).sin() * 0.55
                + (2.0 * std::f32::consts::PI * 660.0 * t).sin() * 0.25)
                * 26000.0
        } else {
            0.0
        };
        wav.extend_from_slice(&(sample as i16).to_le_bytes());
    }
    wav
}

/// Generates a real PDF-1.4 invoice containing structured tables, amounts, dates, emails, and key-values.
fn make_real_pdf() -> Vec<u8> {
    let content = concat!(
        "BT\n/F1 11 Tf\n50 760 Td\n16 TL\n",
        "(ALKYVO CLOUD STUDIO - INVOICE) Tj\n",
        "T* (Invoice: INV-2026-089) Tj\n",
        "T* (Date: 2026-12-12) Tj\n",
        "T* (Contact: billing@alkyvo.io) Tj\n",
        "T* (Item | Quantity | Total) Tj\n",
        "T* (WebGPU_License | 4 | 1000.00 EUR) Tj\n",
        "T* (Cloud_Rust_Pack | 2 | 1076.60 EUR) Tj\n",
        "T* (Total_Due: 2076.60 EUR) Tj\n",
        "ET"
    );
    let stream_len = content.len();
    format!(
        "%PDF-1.4\n\
         1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n\
         2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n\
         3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Contents 4 0 R >>\nendobj\n\
         4 0 obj\n<< /Length {stream_len} >>\nstream\n{content}\nendstream\nendobj\n\
         trailer\n<< /Root 1 0 R >>\n%%EOF\n"
    )
    .into_bytes()
}

async fn upload_bytes(
    client: &reqwest::Client,
    base_url: &str,
    filename: &str,
    mime: &str,
    bytes: &[u8],
) -> StoredFileRecord {
    let boundary = "----AlkyvoTestBoundary987654321";
    let body = build_multipart_body(boundary, filename, mime, bytes);
    let resp = client
        .post(format!("{}/api/v1/files", base_url))
        .header(
            "Content-Type",
            format!("multipart/form-data; boundary={}", boundary),
        )
        .body(body)
        .send()
        .await
        .expect("upload request");

    assert_eq!(resp.status(), 201);
    assert_eq!(
        resp.headers()
            .get("cross-origin-resource-policy")
            .and_then(|v| v.to_str().ok()),
        Some("cross-origin")
    );
    resp.json::<StoredFileRecord>().await.expect("parse file")
}

async fn wait_for_job(client: &reqwest::Client, base_url: &str, job_id: &str) -> JobRecord {
    for _ in 0..80 {
        let resp = client
            .get(format!("{}/api/v1/jobs/{}", base_url, job_id))
            .send()
            .await
            .unwrap();
        assert_eq!(resp.status(), 200);
        let job: JobRecord = resp.json().await.unwrap();
        if matches!(
            job.status,
            JobStatus::Completed | JobStatus::Cached | JobStatus::Failed
        ) {
            return job;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    panic!("Timed out waiting for job {}", job_id);
}

#[tokio::test]
async fn test_full_rest_dedup_pipelines_cache_and_corp_headers() {
    let srv = TestServer::start(4, 32).await;
    let client = reqwest::Client::new();

    // 1. Health check + mandatory COEP/CORP headers (even on 404 errors!)
    let health_resp = client
        .get(format!("{}/api/v1/health", srv.base_url))
        .send()
        .await
        .unwrap();
    assert_eq!(health_resp.status(), 200);
    assert_eq!(
        health_resp
            .headers()
            .get("cross-origin-resource-policy")
            .unwrap(),
        "cross-origin"
    );
    let health_json: Value = health_resp.json().await.unwrap();
    assert_eq!(health_json["status"], "ok");
    assert_eq!(health_json["sqlite_wal"], true);
    assert_eq!(health_json["max_workers"], 4);
    assert_eq!(health_json["queue_capacity"], 32);

    let not_found_resp = client
        .get(format!("{}/api/v1/does-not-exist", srv.base_url))
        .send()
        .await
        .unwrap();
    assert_eq!(not_found_resp.status(), 404);
    assert_eq!(
        not_found_resp
            .headers()
            .get("cross-origin-resource-policy")
            .unwrap(),
        "cross-origin"
    );

    // 2. Streaming multipart upload + BLAKE3 deduplication + streaming download
    let png_bytes = make_real_png();
    let wav_bytes = make_real_wav();
    let pdf_bytes = make_real_pdf();

    let png_rec = upload_bytes(&client, &srv.base_url, "subject.png", "image/png", &png_bytes).await;
    assert_eq!(png_rec.blake3_hash, blake3_hash_bytes(&png_bytes));
    assert!(!png_rec.deduplicated);

    let png_dup =
        upload_bytes(&client, &srv.base_url, "subject_copy.png", "image/png", &png_bytes).await;
    assert_eq!(png_dup.blake3_hash, png_rec.blake3_hash);
    assert!(png_dup.deduplicated);

    // Verify single deduplicated blob on disk and exact byte download
    let dl_resp = client
        .get(format!("{}{}", srv.base_url, png_rec.download_url))
        .send()
        .await
        .unwrap();
    assert_eq!(dl_resp.status(), 200);
    assert_eq!(
        dl_resp
            .headers()
            .get("cross-origin-resource-policy")
            .unwrap(),
        "cross-origin"
    );
    let dl_bytes = dl_resp.bytes().await.unwrap();
    assert_eq!(dl_bytes.as_ref(), png_bytes.as_slice());

    let wav_rec = upload_bytes(&client, &srv.base_url, "voice.wav", "audio/wav", &wav_bytes).await;
    let pdf_rec = upload_bytes(
        &client,
        &srv.base_url,
        "invoice.pdf",
        "application/pdf",
        &pdf_bytes,
    )
    .await;

    // 3. Workflows CRUD & DAG Planning
    let workflows: Vec<Value> = client
        .get(format!("{}/api/v1/workflows", srv.base_url))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(workflows.len(), 3);

    let wf_img = workflows
        .iter()
        .find(|w| w["id"] == "wf-image-cutout")
        .unwrap()
        .clone();
    let wf_aud = workflows
        .iter()
        .find(|w| w["id"] == "wf-audio-whisper")
        .unwrap()
        .clone();
    let wf_doc = workflows
        .iter()
        .find(|w| w["id"] == "wf-doc-intelligence")
        .unwrap()
        .clone();

    // Custom workflow create + fetch + delete
    let mut custom_wf = wf_doc.clone();
    custom_wf["id"] = json!("wf-custom-invoice");
    custom_wf["name"] = json!("Custom Invoice Workflow");
    let save_resp = client
        .post(format!("{}/api/v1/workflows", srv.base_url))
        .json(&custom_wf)
        .send()
        .await
        .unwrap();
    assert_eq!(save_resp.status(), 201);

    let del_preset = client
        .delete(format!("{}/api/v1/workflows/wf-image-cutout", srv.base_url))
        .send()
        .await
        .unwrap();
    assert_eq!(del_preset.status(), 400);

    let del_custom = client
        .delete(format!(
            "{}/api/v1/workflows/wf-custom-invoice",
            srv.base_url
        ))
        .send()
        .await
        .unwrap();
    assert_eq!(del_custom.status(), 200);

    // DAG Planner (WebGPU local routing + cycle rejection)
    let plan_resp: Value = client
        .post(format!("{}/api/v1/dag/plan", srv.base_url))
        .json(&json!({
            "dag": wf_img,
            "hardware": {
                "has_webgpu": true,
                "vram_estimate_mb": 4096,
                "hardware_concurrency": 8,
                "is_mobile": false,
                "network_bandwidth_mbps": 120.0,
                "file_size_bytes": png_rec.size_bytes,
                "cross_origin_isolated": true,
                "wasm_simd_supported": true
            },
            "input_hash": png_rec.blake3_hash
        }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(plan_resp["is_valid"], true);

    let bad_cycle_resp = client
        .post(format!("{}/api/v1/dag/plan", srv.base_url))
        .json(&json!({
            "dag": {
                "id": "bad-cycle",
                "name": "Cyclic",
                "routing_policy": "AutoHybrid",
                "nodes": [
                    { "id": "a", "kind": "AiBackgroundRemoval", "label": "A", "params": {} },
                    { "id": "b", "kind": "RustImageTransform", "label": "B", "params": {} }
                ],
                "edges": [
                    { "id": "e1", "source": "a", "target": "b" },
                    { "id": "e2", "source": "b", "target": "a" }
                ]
            }
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(bad_cycle_resp.status(), 400);

    // 4. Real Cloud Rust Image Job + Deterministic BLAKE3 Cache Hit (key-order invariant!)
    let submit_img = client
        .post(format!("{}/api/v1/jobs", srv.base_url))
        .json(&json!({
            "file_id": png_rec.id,
            "dag": wf_img,
            "params": { "backdrop_mode": "transparent", "feather_radius": 1 }
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(submit_img.status(), 202);
    let submitted_img_job: JobRecord = submit_img.json().await.unwrap();
    let img_done = wait_for_job(&client, &srv.base_url, &submitted_img_job.id).await;
    assert_eq!(img_done.status, JobStatus::Completed);
    assert_eq!(img_done.output_artifacts.len(), 1);

    let cutout_bytes = client
        .get(format!(
            "{}{}",
            srv.base_url, img_done.output_artifacts[0].download_url
        ))
        .send()
        .await
        .unwrap()
        .bytes()
        .await
        .unwrap();
    assert_eq!(&cutout_bytes[0..8], b"\x89PNG\r\n\x1a\n");

    // Re-submit using the DUPLICATE file_id AND reversed JSON parameter key order -> MUST hit BLAKE3 cache!
    let cached_resp = client
        .post(format!("{}/api/v1/jobs", srv.base_url))
        .json(&json!({
            "file_id": png_dup.id,
            "dag": wf_img,
            "params": { "feather_radius": 1, "backdrop_mode": "transparent" }
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(cached_resp.status(), 200);
    let cached_job: JobRecord = cached_resp.json().await.unwrap();
    assert_eq!(cached_job.status, JobStatus::Cached);
    assert_eq!(cached_job.cache_key, img_done.cache_key);
    assert_eq!(cached_job.output_artifacts, img_done.output_artifacts);

    // 5. Real Cloud Rust Audio Job (WAV -> VAD -> SRT + VTT + Summary JSON)
    let aud_submit: JobRecord = client
        .post(format!("{}/api/v1/jobs", srv.base_url))
        .json(&json!({ "file_id": wav_rec.id, "dag": wf_aud }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let aud_done = wait_for_job(&client, &srv.base_url, &aud_submit.id).await;
    assert_eq!(aud_done.status, JobStatus::Completed);
    assert_eq!(aud_done.output_artifacts.len(), 3);
    let aud_res = aud_done.result_json.unwrap();
    assert!(aud_res["srt"].as_str().unwrap().contains("-->"));
    assert!(aud_res["vtt"].as_str().unwrap().starts_with("WEBVTT"));
    assert!(!aud_res["segments"].as_array().unwrap().is_empty());

    // 6. Real Cloud Rust PDF Document Job (PDF-1.4 -> Tables, Amounts, Dates, Entities, CSV, MD)
    let doc_submit: JobRecord = client
        .post(format!("{}/api/v1/jobs", srv.base_url))
        .json(&json!({ "file_id": pdf_rec.id, "dag": wf_doc }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let doc_done = wait_for_job(&client, &srv.base_url, &doc_submit.id).await;
    assert_eq!(doc_done.status, JobStatus::Completed);
    assert!(doc_done.output_artifacts.len() >= 3); // .json, .csv, .md
    let doc_res_str = serde_json::to_string(&doc_done.result_json).unwrap();
    assert!(doc_res_str.contains("INV-2026-089"));
    assert!(doc_res_str.contains("2076.6"));
    assert!(doc_res_str.contains("billing@alkyvo.io"));
}

#[tokio::test]
async fn test_backpressure_429_and_websocket_telemetry_stream() {
    let srv = TestServer::start(1, 1).await;
    let client = reqwest::Client::new();

    // 1. Connect raw RFC-6455 WebSocket to /api/v1/ws and assert immediate WelcomeSnapshot
    let mut tcp = TcpStream::connect(("127.0.0.1", srv.port)).await.unwrap();
    let handshake = format!(
        "GET /api/v1/ws HTTP/1.1\r\n\
         Host: 127.0.0.1:{}\r\n\
         Upgrade: websocket\r\n\
         Connection: Upgrade\r\n\
         Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n\
         Sec-WebSocket-Version: 13\r\n\r\n",
        srv.port
    );
    tcp.write_all(handshake.as_bytes()).await.unwrap();

    let mut buf = vec![0u8; 8192];
    let mut filled = 0usize;
    loop {
        let n = tcp.read(&mut buf[filled..]).await.unwrap();
        assert!(n > 0);
        filled += n;
        if buf[..filled].windows(4).any(|w| w == b"\r\n\r\n") {
            break;
        }
    }
    let hdr_end = buf[..filled]
        .windows(4)
        .position(|w| w == b"\r\n\r\n")
        .unwrap()
        + 4;
    let hdr_str = std::str::from_utf8(&buf[..hdr_end]).unwrap();
    assert!(hdr_str.contains("101 Switching Protocols"));

    // Read first WS text frame (WelcomeSnapshot)
    let mut leftover = buf[hdr_end..filled].to_vec();
    let welcome_event = read_unmasked_ws_frame(&mut tcp, &mut leftover).await;
    assert!(matches!(welcome_event, WsEvent::WelcomeSnapshot { .. }));

    // Trigger local 0 EUR WebGPU telemetry and verify live StatsUpdated event over WebSocket!
    let stats_resp: PlatformStats = client
        .post(format!("{}/api/v1/stats/telemetry", srv.base_url))
        .json(&json!({
            "target": "LocalWebGpu",
            "bytes_processed": 2097152,
            "elapsed_ms": 180,
            "saved_eur": 0.032
        }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(stats_resp.local_executions, 1);
    assert_eq!(stats_resp.local_zero_euro_ratio, 1.0);

    let next_event = read_unmasked_ws_frame(&mut tcp, &mut leftover).await;
    match next_event {
        WsEvent::StatsUpdated(s) => {
            assert_eq!(s.local_executions, 1);
            assert_eq!(s.local_bytes_processed, 2_097_152);
        }
        other => panic!("Expected StatsUpdated WS event, got {:?}", other),
    }

    // 2. Test bounded mpsc backpressure -> 429 Too Many Requests when workers + queue are saturated
    let held_permit = srv
        .state
        .worker_semaphore
        .clone()
        .acquire_owned()
        .await
        .unwrap();

    let workflows: Vec<Value> = client
        .get(format!("{}/api/v1/workflows", srv.base_url))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let wf_doc = workflows
        .iter()
        .find(|w| w["id"] == "wf-doc-intelligence")
        .unwrap();

    // Note: dispatcher task awaits semaphore after popping 1 item from rx, and channel capacity is 1,
    // so at most 2 items can sit in (dispatcher awaiting permit + 1 buffered slot), and the 3rd MUST 429!
    let mut got_429 = false;
    for i in 0..4 {
        let res = client
            .post(format!("{}/api/v1/jobs", srv.base_url))
            .json(&json!({
                "dag": wf_doc,
                "input_text": format!("Invoice: INV-BP-{}\nTotal: {}.00 EUR", i, 100 + i)
            }))
            .send()
            .await
            .unwrap();
        if res.status() == 429 {
            got_429 = true;
            break;
        }
        // Give dispatcher 10ms to pull first item and block on held semaphore permit
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    assert!(got_429, "Expected 429 Too Many Requests under backpressure");
    drop(held_permit);
}

async fn read_unmasked_ws_frame(tcp: &mut TcpStream, leftover: &mut Vec<u8>) -> WsEvent {
    while leftover.len() < 2 {
        let mut tmp = [0u8; 4096];
        let n = tcp.read(&mut tmp).await.unwrap();
        assert!(n > 0);
        leftover.extend_from_slice(&tmp[..n]);
    }
    let len_byte = leftover[1] & 0x7F;
    let (payload_len, header_len) = if len_byte == 126 {
        while leftover.len() < 4 {
            let mut tmp = [0u8; 4096];
            let n = tcp.read(&mut tmp).await.unwrap();
            leftover.extend_from_slice(&tmp[..n]);
        }
        (
            u16::from_be_bytes([leftover[2], leftover[3]]) as usize,
            4usize,
        )
    } else if len_byte == 127 {
        while leftover.len() < 10 {
            let mut tmp = [0u8; 4096];
            let n = tcp.read(&mut tmp).await.unwrap();
            leftover.extend_from_slice(&tmp[..n]);
        }
        let mut arr = [0u8; 8];
        arr.copy_from_slice(&leftover[2..10]);
        (u64::from_be_bytes(arr) as usize, 10usize)
    } else {
        (len_byte as usize, 2usize)
    };

    while leftover.len() < header_len + payload_len {
        let mut tmp = [0u8; 4096];
        let n = tcp.read(&mut tmp).await.unwrap();
        assert!(n > 0);
        leftover.extend_from_slice(&tmp[..n]);
    }

    let frame_bytes = leftover[header_len..header_len + payload_len].to_vec();
    leftover.drain(..header_len + payload_len);
    serde_json::from_slice::<WsEvent>(&frame_bytes).expect("valid WsEvent JSON frame")
}
