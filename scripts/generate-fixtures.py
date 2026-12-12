#!/usr/bin/env python3
"""
Generates real binary media & document fixtures for Alkyvo E2E testing:
1. fixtures/generated/sample_voice.wav   — Real 16-bit 16kHz mono RIFF/WAVE audio
2. fixtures/generated/sample_subject.png — Real 640x480 RGB PNG with distinct foreground subject & background
3. fixtures/generated/sample_invoice.pdf — Real valid PDF-1.4 document with text, metadata, amounts, dates & table
"""

import math
import os
import shutil
import struct
import subprocess
import wave
import zlib
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
OUT_DIR = ROOT / "fixtures" / "generated"


def generate_wav(path: Path) -> None:
    espeak = shutil.which("espeak-ng") or shutil.which("espeak")
    if espeak:
        try:
            subprocess.run(
                [
                    espeak,
                    "-v",
                    "en",
                    "-s",
                    "155",
                    "-w",
                    str(path),
                    "Welcome to Alkyvo hybrid studio. Local WebGPU and Rust WebAssembly execution with zero server cost.",
                ],
                check=True,
                stdout=subprocess.DEVNULL,
                stderr=subprocess.DEVNULL,
            )
            if path.exists() and path.stat().st_size > 4096:
                return
        except Exception:
            pass

    # Fallback: synthesize realistic multi-syllable speech-cadence harmonic formants at 16 kHz mono 16-bit PCM
    sample_rate = 16000
    duration_s = 4.2
    total_samples = int(sample_rate * duration_s)
    # Syllable envelopes (start_s, end_s, f0_hz, f1_hz, f2_hz)
    syllables = [
        (0.15, 0.45, 135.0, 520.0, 1480.0),
        (0.50, 0.85, 148.0, 610.0, 1720.0),
        (0.92, 1.30, 142.0, 440.0, 1020.0),
        (1.55, 1.95, 160.0, 700.0, 1950.0),
        (2.02, 2.45, 150.0, 530.0, 1550.0),
        (2.70, 3.15, 138.0, 480.0, 1320.0),
        (3.22, 3.85, 128.0, 400.0, 1180.0),
    ]
    frames = bytearray()
    for i in range(total_samples):
        t = i / sample_rate
        val = 0.0
        for s_start, s_end, f0, f1, f2 in syllables:
            if s_start <= t <= s_end:
                local_u = (t - s_start) / (s_end - s_start)
                env = math.sin(math.pi * local_u) ** 0.65
                glottal = (
                    0.50 * math.sin(2.0 * math.pi * f0 * t)
                    + 0.30 * math.sin(2.0 * math.pi * f1 * t)
                    + 0.20 * math.sin(2.0 * math.pi * f2 * t)
                )
                val += env * glottal
                break
        sample_i16 = max(-32767, min(32767, int(val * 24000)))
        frames += struct.pack("<h", sample_i16)

    with wave.open(str(path), "wb") as wf:
        wf.setnchannels(1)
        wf.setsampwidth(2)
        wf.setframerate(sample_rate)
        wf.writeframes(bytes(frames))


def _png_chunk(chunk_type: bytes, data: bytes) -> bytes:
    crc = zlib.crc32(chunk_type + data) & 0xFFFFFFFF
    return struct.pack(">I", len(data)) + chunk_type + data + struct.pack(">I", crc)


def generate_png(path: Path) -> None:
    width, height = 640, 480
    cx, cy = width * 0.5, height * 0.54
    raw_rows = bytearray()

    for y in range(height):
        raw_rows.append(0)  # Filter type 0 (None)
        for x in range(width):
            # Soft studio backdrop gradient (warm slate-blue periphery)
            bg_r = int(218 - 35 * (y / height))
            bg_g = int(226 - 30 * (y / height))
            bg_b = int(238 - 18 * (x / width))

            # Distinct foreground subject: stylized head + shoulders + glowing emblem
            head_dist = math.hypot((x - cx) / 74.0, (y - (cy - 78.0)) / 86.0)
            torso_dist = math.hypot((x - cx) / 155.0, (y - (cy + 145.0)) / 145.0)
            badge_dist = math.hypot((x - cx) / 36.0, (y - (cy + 85.0)) / 36.0)

            if badge_dist <= 1.0:
                r, g, b = 14, 210, 245
            elif head_dist <= 1.0:
                shade = max(0.35, 1.0 - 0.45 * head_dist)
                r = int(42 * shade + 18)
                g = int(58 * shade + 24)
                b = int(96 * shade + 38)
            elif torso_dist <= 1.0 and y >= cy + 8:
                shade = max(0.3, 1.0 - 0.4 * torso_dist)
                r = int(28 * shade + 15)
                g = int(46 * shade + 20)
                b = int(82 * shade + 35)
            else:
                r, g, b = bg_r, bg_g, bg_b

            raw_rows.extend((max(0, min(255, r)), max(0, min(255, g)), max(0, min(255, b))))

    ihdr = struct.pack(">IIBBBBB", width, height, 8, 2, 0, 0, 0)
    compressed = zlib.compress(bytes(raw_rows), level=6)
    png_bytes = (
        b"\x89PNG\r\n\x1a\n"
        + _png_chunk(b"IHDR", ihdr)
        + _png_chunk(b"IDAT", compressed)
        + _png_chunk(b"IEND", b"")
    )
    path.write_bytes(png_bytes)


def _pdf_escape(text: str) -> str:
    return text.replace("\\", "\\\\").replace("(", "\\(").replace(")", "\\)")


def generate_pdf(path: Path) -> None:
    lines = [
        "ALKYVO CLOUD & HYBRID STUDIO - TAX INVOICE",
        "Invoice: INV-2026-089",
        "Date: 2026-12-12",
        "Customer: Atelier Media Europe SAS",
        "Contact: billing@alkyvo.io",
        "Website: https://alkyvo.io",
        "",
        "Item | Quantity | Unit_Price | Line_Total",
        "WebGPU_Studio_Enterprise | 5 | 250.00 EUR | 1250.00 EUR",
        "Rust_Cloud_Worker_Pack | 2 | 240.25 EUR | 480.50 EUR",
        "OPFS_Zero_Cost_Pipeline | 10 | 0.00 EUR | 0.00 EUR",
        "",
        "Subtotal: 1730.50 EUR",
        "VAT_20pct: 346.10 EUR",
        "Total_Due: 2076.60 EUR",
        "Notes: 84 percent of media nodes executed locally on WebGPU at 0.00 EUR server cost.",
    ]

    content_ops = ["BT", "/F1 11 Tf", "50 760 Td", "16 TL"]
    for idx, line in enumerate(lines):
        escaped = _pdf_escape(line)
        if idx == 0:
            content_ops.append(f"({escaped}) Tj")
        else:
            content_ops.append(f"T* ({escaped}) Tj")
    content_ops.append("ET")
    stream_bytes = "\n".join(content_ops).encode("latin-1")

    objects = [
        b"1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n",
        b"2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n",
        b"3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>\nendobj\n",
        b"4 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>\nendobj\n",
        f"5 0 obj\n<< /Length {len(stream_bytes)} >>\nstream\n".encode("latin-1")
        + stream_bytes
        + b"\nendstream\nendobj\n",
    ]

    out = bytearray(b"%PDF-1.4\n%\xe2\xe3\xcf\xd3\n")
    offsets = [0]
    for obj in objects:
        offsets.append(len(out))
        out.extend(obj)

    xref_pos = len(out)
    out.extend(f"xref\n0 {len(offsets)}\n".encode("latin-1"))
    out.extend(b"0000000000 65535 f \n")
    for off in offsets[1:]:
        out.extend(f"{off:010d} 00000 n \n".encode("latin-1"))

    out.extend(
        (
            f"trailer\n<< /Size {len(offsets)} /Root 1 0 R >>\n"
            f"startxref\n{xref_pos}\n%%EOF\n"
        ).encode("latin-1")
    )
    path.write_bytes(bytes(out))


def main() -> None:
    OUT_DIR.mkdir(parents=True, exist_ok=True)
    wav_path = OUT_DIR / "sample_voice.wav"
    png_path = OUT_DIR / "sample_subject.png"
    pdf_path = OUT_DIR / "sample_invoice.pdf"

    generate_wav(wav_path)
    generate_png(png_path)
    generate_pdf(pdf_path)

    for p in (wav_path, png_path, pdf_path):
        print(f"[OK] Generated {p.relative_to(ROOT)} ({p.stat().st_size:,} bytes)")


if __name__ == "__main__":
    main()
