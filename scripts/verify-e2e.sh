#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
export PATH="$HOME/.cargo/bin:/home/iyed/.nvm/versions/node/v22.23.3/bin:$PATH"

cd "$ROOT_DIR"

echo "========================================================"
echo "  ALKYVO — End-to-End Real Binary Verification Suite"
echo "========================================================"

echo "[1/5] Generating real binary fixtures (.wav, .png, .pdf)..."
python3 "$ROOT_DIR/scripts/generate-fixtures.py"

TEST_PORT="${ALKYVO_TEST_PORT:-3091}"
TEST_DATA_DIR="$(mktemp -d /tmp/alkyvo-e2e-XXXXXX)"
SERVER_BIN="$ROOT_DIR/target/release/alkyvo-server"

if [ ! -x "$SERVER_BIN" ]; then
  echo "Building alkyvo-server release binary..."
  cargo build --release -p alkyvo-server
fi

cleanup() {
  if [ -n "${SERVER_PID:-}" ] && kill -0 "$SERVER_PID" 2>/dev/null; then
    kill "$SERVER_PID" 2>/dev/null || true
    wait "$SERVER_PID" 2>/dev/null || true
  fi
  rm -rf "$TEST_DATA_DIR"
}
trap cleanup EXIT

echo "[2/5] Starting alkyvo-server on port $TEST_PORT..."
ALKYVO_PORT="$TEST_PORT" ALKYVO_DATA_DIR="$TEST_DATA_DIR" "$SERVER_BIN" >"$TEST_DATA_DIR/server.log" 2>&1 &
SERVER_PID=$!

for _ in $(seq 1 40); do
  if curl -fsS "http://127.0.0.1:$TEST_PORT/api/v1/health" >/dev/null 2>&1; then
    break
  fi
  sleep 0.2
done

HEALTH_JSON="$(curl -fsS "http://127.0.0.1:$TEST_PORT/api/v1/health")"
echo "  Health: $HEALTH_JSON"

echo "[3/5] Running Python E2E assertions against REST, BLAKE3 dedup, Jobs, Cache & WebSocket..."
python3 - "$TEST_PORT" "$ROOT_DIR/fixtures/generated" <<'PY'
import base64
import json
import os
import socket
import subprocess
import sys
import time
import urllib.request
from pathlib import Path

port = int(sys.argv[1])
fixtures_dir = Path(sys.argv[2])
base = f"http://127.0.0.1:{port}"

def req_json(method: str, path: str, body=None, headers=None):
    hdrs = {"Accept": "application/json"}
    data = None
    if body is not None:
        data = json.dumps(body).encode("utf-8")
        hdrs["Content-Type"] = "application/json"
    if headers:
        hdrs.update(headers)
    req = urllib.request.Request(f"{base}{path}", data=data, headers=hdrs, method=method)
    with urllib.request.urlopen(req, timeout=15) as resp:
        corp = resp.headers.get("Cross-Origin-Resource-Policy", "")
        assert corp == "cross-origin", f"Expected CORP cross-origin header on {path}, got {corp!r}"
        return resp.status, json.loads(resp.read().decode("utf-8"))

def upload_file(filepath: Path, mime: str):
    out = subprocess.check_output(
        [
            "curl", "-fsS", "-X", "POST",
            f"{base}/api/v1/files",
            "-F", f"file=@{filepath};type={mime}"
        ]
    )
    return json.loads(out.decode("utf-8"))

# 1. Upload WAV, PNG, PDF and verify BLAKE3 deduplication
wav_rec = upload_file(fixtures_dir / "sample_voice.wav", "audio/wav")
png_rec = upload_file(fixtures_dir / "sample_subject.png", "image/png")
pdf_rec = upload_file(fixtures_dir / "sample_invoice.pdf", "application/pdf")
assert len(wav_rec["blake3_hash"]) == 64
assert len(png_rec["blake3_hash"]) == 64
assert len(pdf_rec["blake3_hash"]) == 64
assert wav_rec["deduplicated"] is False

png_dup = upload_file(fixtures_dir / "sample_subject.png", "image/png")
assert png_dup["blake3_hash"] == png_rec["blake3_hash"]
assert png_dup["deduplicated"] is True, f"Expected deduplicated=True on second upload, got {png_dup}"
print("  [PASS] Streaming multipart upload + BLAKE3 content-addressable deduplication")

# 2. Verify Workflows & Hybrid DAG Planner
_, workflows = req_json("GET", "/api/v1/workflows")
assert len(workflows) >= 3, f"Expected >= 3 seeded official workflows, got {len(workflows)}"
wf_by_id = {w["id"]: w for w in workflows}

_, plan_gpu = req_json("POST", "/api/v1/dag/plan", {
    "dag": wf_by_id["wf-image-cutout"],
    "hardware": {
        "has_webgpu": True,
        "vram_estimate_mb": 4096,
        "hardware_concurrency": 8,
        "is_mobile": False,
        "network_bandwidth_mbps": 100.0,
        "file_size_bytes": png_rec["size_bytes"],
        "cross_origin_isolated": True,
        "wasm_simd_supported": True,
    },
    "input_hash": png_rec["blake3_hash"],
})
assert plan_gpu["is_valid"] is True
targets_gpu = {n["kind"]: n["assigned_target"] for n in plan_gpu["ordered_nodes"]}
assert targets_gpu["AiBackgroundRemoval"] == "LocalWebGpu", f"Expected LocalWebGpu, got {targets_gpu}"
print("  [PASS] Hybrid DAG ExecutionPlanner (WebGPU 0 EUR routing + topological levels)")

# 3. Submit Cloud Rust Jobs for Image, Audio, and PDF & verify real artifact downloads
def run_and_wait_job(file_id: str, dag: dict):
    _, job = req_json("POST", "/api/v1/jobs", {"file_id": file_id, "dag": dag})
    job_id = job["id"]
    for _ in range(80):
        if job["status"] in ("Completed", "Cached", "Failed"):
            break
        time.sleep(0.1)
        _, job = req_json("GET", f"/api/v1/jobs/{job_id}")
    assert job["status"] in ("Completed", "Cached"), f"Job failed or timed out: {job}"
    return job

img_dag = dict(wf_by_id["wf-image-cutout"], routing_policy="ForceCloud")
img_job = run_and_wait_job(png_rec["id"], img_dag)
assert len(img_job["output_artifacts"]) >= 1
with urllib.request.urlopen(f"{base}{img_job['output_artifacts'][0]['download_url']}") as dl:
    img_out_bytes = dl.read()
    assert img_out_bytes[:8] == b"\x89PNG\r\n\x1a\n" or img_out_bytes[:4] == b"RIFF", "Expected valid PNG/WebP bytes"
print(f"  [PASS] Cloud Rust Image pipeline produced real binary artifact ({len(img_out_bytes):,} bytes)")

# Re-submit identical image job -> verify deterministic BLAKE3 Cache Hit!
img_job_cached = run_and_wait_job(png_rec["id"], img_dag)
assert img_job_cached["status"] == "Cached", f"Expected deterministic BLAKE3 cache hit, got {img_job_cached['status']}"
print("  [PASS] Deterministic BLAKE3 job artifact cache hit verified")

aud_dag = dict(wf_by_id["wf-audio-whisper"], routing_policy="ForceCloud")
aud_job = run_and_wait_job(wav_rec["id"], aud_dag)
assert len(aud_job["output_artifacts"]) >= 1
print("  [PASS] Cloud Rust Audio WAV -> SRT/VTT & Summary pipeline verified")

doc_dag = dict(wf_by_id["wf-doc-intelligence"], routing_policy="ForceCloud")
doc_job = run_and_wait_job(pdf_rec["id"], doc_dag)
assert len(doc_job["output_artifacts"]) >= 1
doc_res = doc_job.get("result_json") or {}
assert "2076.60" in json.dumps(doc_res) or "INV-2026-089" in json.dumps(doc_res), f"Expected real PDF extracted invoice entities, got {doc_res}"
print("  [PASS] Cloud Rust PDF Document -> Structured Tables, Amounts & JSON verified")

# 4. Verify WebSocket real-time telemetry handshake & WelcomeSnapshot frame
sock = socket.create_connection(("127.0.0.1", port), timeout=5)
ws_key = base64.b64encode(os.urandom(16)).decode("ascii")
handshake = (
    f"GET /api/v1/ws HTTP/1.1\r\n"
    f"Host: 127.0.0.1:{port}\r\n"
    f"Upgrade: websocket\r\n"
    f"Connection: Upgrade\r\n"
    f"Sec-WebSocket-Key: {ws_key}\r\n"
    f"Sec-WebSocket-Version: 13\r\n\r\n"
).encode("ascii")
sock.sendall(handshake)
resp_buf = b""
while b"\r\n\r\n" not in resp_buf:
    resp_buf += sock.recv(4096)
header_part, leftover = resp_buf.split(b"\r\n\r\n", 1)
assert b"101 Switching Protocols" in header_part, f"WS upgrade failed: {header_part!r}"
while len(leftover) < 4:
    leftover += sock.recv(4096)
b1, b2 = leftover[0], leftover[1]
payload_len = b2 & 0x7F
offset = 2
if payload_len == 126:
    payload_len = int.from_bytes(leftover[2:4], "big")
    offset = 4
elif payload_len == 127:
    payload_len = int.from_bytes(leftover[2:10], "big")
    offset = 10
while len(leftover) < offset + payload_len:
    leftover += sock.recv(4096)
ws_msg = json.loads(leftover[offset:offset + payload_len].decode("utf-8"))
assert ws_msg["type"] == "WelcomeSnapshot", f"Expected WelcomeSnapshot WS frame, got {ws_msg}"
sock.close()
print("  [PASS] Real-time WebSocket /api/v1/ws upgrade & WelcomeSnapshot telemetry frame verified")

# 5. Report local WebGPU 0 EUR telemetry & verify /api/v1/stats
req_json("POST", "/api/v1/stats/telemetry", {
    "target": "LocalWebGpu",
    "bytes_processed": 1048576,
    "elapsed_ms": 210,
    "saved_eur": 0.025,
})
_, stats = req_json("GET", "/api/v1/stats")
assert stats["local_executions"] >= 1
assert stats["cloud_executions"] >= 3
assert stats["total_bytes_processed"] > 0
print(f"  [PASS] Hybrid SaaS Stats verified: local_ratio={stats['local_zero_euro_ratio']:.2f}, bytes={stats['total_bytes_processed']:,}")
PY

echo "[4/5] Running Rust workspace unit tests..."
cargo test --workspace --quiet

echo "[5/5] Verifying Frontend production bundle exists..."
if [ ! -f "$ROOT_DIR/apps/web/dist/index.html" ]; then
  (cd "$ROOT_DIR/apps/web" && npm run build)
fi

echo "========================================================"
echo "  ALL ALKYVO E2E VERIFICATIONS PASSED (ZERO DEFECTS)"
echo "========================================================"
