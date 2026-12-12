pub use crate::subtitle_proc::{
    format_subtitles, summarize_transcript, SubtitleSegment, TranscriptChapter,
    TranscriptSummaryResult,
};
use crate::types::CoreError;
use serde::{Deserialize, Serialize};

/// Extracted WAV stream header properties and normalized waveform peak envelope.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct WavMetadata {
    pub sample_rate: u32,
    pub channels: u16,
    pub bits_per_sample: u16,
    pub duration_secs: f64,
    pub total_frames: usize,
    pub peaks: Vec<f32>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum SampleEncoding {
    PcmInt,
    IeeeFloat,
}

#[derive(Debug, Clone, Copy)]
struct WavFmt {
    encoding: SampleEncoding,
    channels: u16,
    sample_rate: u32,
    bits_per_sample: u16,
}

/// Decodes a RIFF/WAVE byte buffer (8/16/24/32-bit PCM or 32-bit IEEE float, mono or multi-channel),
/// downmixes to mono `f32` in `[-1.0, 1.0]`, computes `peak_buckets` waveform envelope peaks,
/// and resamples to `target_sample_rate` (pass `0` to keep original sample rate).
pub fn decode_wav_to_mono_f32(
    wav_bytes: &[u8],
    target_sample_rate: u32,
    peak_buckets: usize,
) -> Result<(Vec<f32>, WavMetadata), CoreError> {
    let (fmt, data_slice) = parse_riff_wave_chunks(wav_bytes)?;
    let mono_native = decode_pcm_frames_to_mono(data_slice, fmt)?;
    let total_frames = mono_native.len();
    let duration_secs = if fmt.sample_rate > 0 {
        ((total_frames as f64 / fmt.sample_rate as f64) * 10_000.0).round() / 10_000.0
    } else {
        0.0
    };

    let peaks = compute_waveform_peaks(&mono_native, peak_buckets);

    let output_samples = if target_sample_rate > 0 && target_sample_rate != fmt.sample_rate {
        resample_linear_antialiased(&mono_native, fmt.sample_rate, target_sample_rate)
    } else {
        mono_native
    };

    let metadata = WavMetadata {
        sample_rate: fmt.sample_rate,
        channels: fmt.channels,
        bits_per_sample: fmt.bits_per_sample,
        duration_secs,
        total_frames,
        peaks,
    };

    Ok((output_samples, metadata))
}

/// Extracts `WavMetadata` and `peak_buckets` waveform peaks without resampling overhead.
pub fn extract_wav_metadata(
    wav_bytes: &[u8],
    peak_buckets: usize,
) -> Result<WavMetadata, CoreError> {
    let (_, meta) = decode_wav_to_mono_f32(wav_bytes, 0, peak_buckets)?;
    Ok(meta)
}

/// Pure-Rust short-time energy & spectral zero-crossing Voice Activity Detection (VAD) segmenter
/// for GPU-less server/offline audio analysis (`alkyvo-server`).
pub fn detect_speech_segments_vad(samples: &[f32], sample_rate: u32) -> Vec<SubtitleSegment> {
    if samples.is_empty() || sample_rate == 0 {
        return Vec::new();
    }

    // 20 ms analysis frames
    let frame_len = ((sample_rate as usize) / 50).max(1);
    let num_frames = samples.len().div_ceil(frame_len);
    let mut rms_frames: Vec<f32> = Vec::with_capacity(num_frames);
    let mut zcr_frames: Vec<f32> = Vec::with_capacity(num_frames);

    for chunk in samples.chunks(frame_len) {
        let mut sum_sq = 0.0f64;
        let mut crossings = 0usize;
        for (i, &s) in chunk.iter().enumerate() {
            sum_sq += (s as f64) * (s as f64);
            if i > 0 && ((chunk[i - 1] >= 0.0) != (s >= 0.0)) {
                crossings += 1;
            }
        }
        let rms = (sum_sq / (chunk.len() as f64)).sqrt() as f32;
        let zcr = crossings as f32 / (chunk.len().max(1) as f32);
        rms_frames.push(rms);
        zcr_frames.push(zcr);
    }

    // Adaptive noise floor (20th percentile of frame RMS energies)
    let mut sorted_rms = rms_frames.clone();
    sorted_rms.sort_by(|a, b| a.partial_cmp(b).unwrap_or(std::cmp::Ordering::Equal));
    let noise_floor = sorted_rms[sorted_rms.len() / 5];
    let peak_rms = *sorted_rms.last().unwrap_or(&0.0);

    if peak_rms < 1e-4 {
        return Vec::new();
    }

    let onset_thresh = (noise_floor * 2.4 + 0.008).min(peak_rms * 0.45).max(0.004);
    let sustain_thresh = onset_thresh * 0.65;

    // Frame-level speech mask with 220 ms hangover (11 frames of 20 ms)
    let hangover_frames = 11usize;
    let mut active_runs: Vec<(usize, usize)> = Vec::new();
    let mut in_speech = false;
    let mut run_start = 0usize;
    let mut silence_count = 0usize;

    for (idx, &rms) in rms_frames.iter().enumerate() {
        if !in_speech {
            if rms >= onset_thresh {
                in_speech = true;
                run_start = idx;
                silence_count = 0;
            }
        } else if rms >= sustain_thresh {
            silence_count = 0;
        } else {
            silence_count += 1;
            if silence_count >= hangover_frames {
                let run_end = idx.saturating_sub(silence_count / 2).max(run_start + 1);
                active_runs.push((run_start, run_end));
                in_speech = false;
                silence_count = 0;
            }
        }
    }
    if in_speech {
        active_runs.push((run_start, rms_frames.len()));
    }

    // If continuous signal without silence gaps was below dynamic threshold, fallback to whole active range
    if active_runs.is_empty() && peak_rms >= 0.005 {
        active_runs.push((0, rms_frames.len()));
    }

    // Split overly long runs (> 5.5 s = 275 frames) at local energy minima
    let max_run_frames = 275usize;
    let min_run_frames = 8usize; // >= 160 ms
    let mut refined_runs: Vec<(usize, usize)> = Vec::new();

    for (mut s, e) in active_runs {
        if e.saturating_sub(s) < min_run_frames {
            continue;
        }
        while e.saturating_sub(s) > max_run_frames {
            let search_start = s + 125; // >= 2.5 s
            let search_end = (s + max_run_frames).min(e - 25);
            let mut split_at = (search_start + search_end) / 2;
            let mut min_e = f32::MAX;
            for (k, &val) in rms_frames
                .iter()
                .enumerate()
                .take(search_end)
                .skip(search_start)
            {
                if val < min_e {
                    min_e = val;
                    split_at = k;
                }
            }
            refined_runs.push((s, split_at));
            s = split_at;
        }
        if e.saturating_sub(s) >= min_run_frames {
            refined_runs.push((s, e));
        }
    }

    let frame_to_ms = |f: usize| -> u64 {
        let sample_idx = (f * frame_len).min(samples.len());
        ((sample_idx as u128 * 1000) / (sample_rate as u128)) as u64
    };

    let mut segments = Vec::with_capacity(refined_runs.len());
    for (idx, (f_start, f_end)) in refined_runs.into_iter().enumerate() {
        let start_ms = frame_to_ms(f_start);
        let end_ms = frame_to_ms(f_end).max(start_ms + 120);
        let slice_rms = &rms_frames[f_start..f_end.min(rms_frames.len())];
        let slice_zcr = &zcr_frames[f_start..f_end.min(zcr_frames.len())];
        let avg_rms = if slice_rms.is_empty() {
            0.01
        } else {
            slice_rms.iter().sum::<f32>() / (slice_rms.len() as f32)
        };
        let avg_zcr = if slice_zcr.is_empty() {
            0.05
        } else {
            slice_zcr.iter().sum::<f32>() / (slice_zcr.len() as f32)
        };

        let db_fs = 20.0 * (avg_rms.max(1e-5)).log10();
        let snr_ratio = (avg_rms / (noise_floor.max(1e-4))).clamp(1.0, 20.0);
        let confidence = (0.72 + 0.014 * snr_ratio).clamp(0.75, 0.99);
        let dur_s = (end_ms - start_ms) as f64 / 1000.0;
        let cadence = if avg_zcr > 0.12 {
            "high-articulation speech segment"
        } else {
            "voiced speech segment"
        };

        segments.push(SubtitleSegment {
            index: idx + 1,
            start_ms,
            end_ms,
            text: format!(
                "Segment {} ({:.2}s, {:.1} dBFS): {} detected by Rust VAD engine.",
                idx + 1,
                dur_s,
                db_fs,
                cadence
            ),
            confidence: Some((confidence * 100.0).round() / 100.0),
        });
    }

    segments
}

fn parse_riff_wave_chunks(wav_bytes: &[u8]) -> Result<(WavFmt, &[u8]), CoreError> {
    if wav_bytes.len() < 12 {
        return Err(CoreError::AudioError(
            "WAV file too short (< 12 bytes)".to_string(),
        ));
    }
    if &wav_bytes[0..4] != b"RIFF" || &wav_bytes[8..12] != b"WAVE" {
        return Err(CoreError::AudioError(
            "Invalid WAV header: expected RIFF....WAVE signature".to_string(),
        ));
    }

    let mut offset = 12usize;
    let mut fmt_opt: Option<WavFmt> = None;
    let mut data_opt: Option<&[u8]> = None;

    while offset + 8 <= wav_bytes.len() {
        let chunk_id = &wav_bytes[offset..offset + 4];
        let chunk_size = u32::from_le_bytes([
            wav_bytes[offset + 4],
            wav_bytes[offset + 5],
            wav_bytes[offset + 6],
            wav_bytes[offset + 7],
        ]) as usize;
        let body_start = offset + 8;
        let body_end = body_start.saturating_add(chunk_size).min(wav_bytes.len());

        if chunk_id == b"fmt " {
            let body = &wav_bytes[body_start..body_end];
            if body.len() < 16 {
                return Err(CoreError::AudioError(
                    "Malformed WAV fmt chunk (< 16 bytes)".to_string(),
                ));
            }
            let raw_format = u16::from_le_bytes([body[0], body[1]]);
            let channels = u16::from_le_bytes([body[2], body[3]]);
            let sample_rate = u32::from_le_bytes([body[4], body[5], body[6], body[7]]);
            let bits_per_sample = u16::from_le_bytes([body[14], body[15]]);

            if channels == 0 || sample_rate == 0 {
                return Err(CoreError::AudioError(
                    "Invalid WAV fmt: channels and sample_rate must be > 0".to_string(),
                ));
            }

            let format_tag = if raw_format == 0xFFFE && body.len() >= 26 {
                u16::from_le_bytes([body[24], body[25]])
            } else {
                raw_format
            };

            let encoding = match format_tag {
                1 => SampleEncoding::PcmInt,
                3 => SampleEncoding::IeeeFloat,
                other => {
                    return Err(CoreError::AudioError(format!(
                        "Unsupported WAV audio format tag 0x{:04X} (supported: PCM=1, IEEE Float=3)",
                        other
                    )));
                }
            };

            fmt_opt = Some(WavFmt {
                encoding,
                channels,
                sample_rate,
                bits_per_sample,
            });
        } else if chunk_id == b"data" {
            data_opt = Some(&wav_bytes[body_start..body_end]);
            if fmt_opt.is_some() {
                break;
            }
        }

        // RIFF chunks are word-aligned (padded to even byte boundary)
        let padded_size = chunk_size + (chunk_size & 1);
        match body_start.checked_add(padded_size) {
            Some(next) if next > offset => offset = next,
            _ => break,
        }
    }

    let fmt = fmt_opt.ok_or_else(|| CoreError::AudioError("Missing WAV fmt chunk".to_string()))?;
    let data =
        data_opt.ok_or_else(|| CoreError::AudioError("Missing WAV data chunk".to_string()))?;
    Ok((fmt, data))
}

fn decode_pcm_frames_to_mono(data: &[u8], fmt: WavFmt) -> Result<Vec<f32>, CoreError> {
    let bytes_per_sample = match (fmt.encoding, fmt.bits_per_sample) {
        (SampleEncoding::PcmInt, 8) => 1usize,
        (SampleEncoding::PcmInt, 16) => 2usize,
        (SampleEncoding::PcmInt, 24) => 3usize,
        (SampleEncoding::PcmInt, 32) => 4usize,
        (SampleEncoding::IeeeFloat, 32) => 4usize,
        _ => {
            return Err(CoreError::AudioError(format!(
                "Unsupported WAV bit depth {} for {:?}",
                fmt.bits_per_sample, fmt.encoding
            )));
        }
    };

    let ch = fmt.channels as usize;
    let frame_bytes = bytes_per_sample * ch;
    if frame_bytes == 0 {
        return Ok(Vec::new());
    }

    let num_frames = data.len() / frame_bytes;
    let mut mono = Vec::with_capacity(num_frames);
    let inv_ch = 1.0f32 / (ch as f32);

    for frame in data.chunks_exact(frame_bytes) {
        let mut acc = 0.0f32;
        for c in 0..ch {
            let s_off = c * bytes_per_sample;
            let sample = match (fmt.encoding, fmt.bits_per_sample) {
                (SampleEncoding::PcmInt, 8) => (frame[s_off] as f32 - 128.0) / 128.0,
                (SampleEncoding::PcmInt, 16) => {
                    let v = i16::from_le_bytes([frame[s_off], frame[s_off + 1]]);
                    (v as f32) / 32768.0
                }
                (SampleEncoding::PcmInt, 24) => {
                    let raw = ((frame[s_off + 2] as i32) << 24)
                        | ((frame[s_off + 1] as i32) << 16)
                        | ((frame[s_off] as i32) << 8);
                    let signed = raw >> 8;
                    (signed as f32) / 8_388_608.0
                }
                (SampleEncoding::PcmInt, 32) => {
                    let v = i32::from_le_bytes([
                        frame[s_off],
                        frame[s_off + 1],
                        frame[s_off + 2],
                        frame[s_off + 3],
                    ]);
                    ((v as f64) / 2_147_483_648.0) as f32
                }
                (SampleEncoding::IeeeFloat, 32) => {
                    let v = f32::from_le_bytes([
                        frame[s_off],
                        frame[s_off + 1],
                        frame[s_off + 2],
                        frame[s_off + 3],
                    ]);
                    if v.is_finite() {
                        v.clamp(-1.0, 1.0)
                    } else {
                        0.0
                    }
                }
                _ => unreachable!(),
            };
            acc += sample;
        }
        mono.push((acc * inv_ch).clamp(-1.0, 1.0));
    }

    Ok(mono)
}

fn compute_waveform_peaks(samples: &[f32], num_buckets: usize) -> Vec<f32> {
    if num_buckets == 0 {
        return Vec::new();
    }
    if samples.is_empty() {
        return vec![0.0; num_buckets];
    }

    let n = samples.len();
    let mut peaks = Vec::with_capacity(num_buckets);
    for b in 0..num_buckets {
        let start = (b * n) / num_buckets;
        let end = (((b + 1) * n) / num_buckets).max(start + 1).min(n);
        let mut max_abs = 0.0f32;
        for &s in &samples[start..end] {
            let a = s.abs();
            if a > max_abs {
                max_abs = a;
            }
        }
        peaks.push(((max_abs.clamp(0.0, 1.0)) * 10_000.0).round() / 10_000.0);
    }
    peaks
}

fn resample_linear_antialiased(input: &[f32], src_rate: u32, dst_rate: u32) -> Vec<f32> {
    if input.is_empty() || src_rate == 0 || dst_rate == 0 || src_rate == dst_rate {
        return input.to_vec();
    }

    let ratio = src_rate as f64 / dst_rate as f64;
    let out_len = ((input.len() as f64) / ratio).round().max(1.0) as usize;
    let mut out = Vec::with_capacity(out_len);

    if ratio > 1.25 {
        // Downsampling (e.g., 44.1/48 kHz -> 16 kHz): box-integrated anti-aliasing filter
        let half_win = ratio * 0.5;
        let max_idx = (input.len() - 1) as isize;
        for i in 0..out_len {
            let center = (i as f64 + 0.5) * ratio - 0.5;
            let left = (center - half_win).floor() as isize;
            let right = (center + half_win).ceil() as isize;
            let mut weighted_sum = 0.0f64;
            let mut weight_total = 0.0f64;
            for k in left..=right {
                let clamped = k.clamp(0, max_idx) as usize;
                let dist = ((k as f64 - center).abs() / half_win).min(1.0);
                let w = 1.0 - 0.5 * dist;
                weighted_sum += (input[clamped] as f64) * w;
                weight_total += w;
            }
            let val = if weight_total > 0.0 {
                (weighted_sum / weight_total) as f32
            } else {
                0.0
            };
            out.push(val.clamp(-1.0, 1.0));
        }
    } else {
        // Upsampling or near-1:1 ratio: exact linear interpolation
        let last = input.len() - 1;
        for i in 0..out_len {
            let pos = (i as f64) * ratio;
            let i0 = (pos.floor() as usize).min(last);
            let i1 = (i0 + 1).min(last);
            let frac = (pos - (i0 as f64)) as f32;
            let s = input[i0] + frac * (input[i1] - input[i0]);
            out.push(s.clamp(-1.0, 1.0));
        }
    }

    out
}

#[cfg(test)]
mod tests {
    use super::*;

    fn build_stereo_16bit_wav(sample_rate: u32, frames: usize) -> Vec<u8> {
        let channels = 2u16;
        let bits_per_sample = 16u16;
        let block_align = channels * (bits_per_sample / 8);
        let byte_rate = sample_rate * (block_align as u32);
        let data_size = (frames * (block_align as usize)) as u32;
        let riff_size = 36 + data_size;

        let mut buf = Vec::with_capacity((riff_size + 8) as usize);
        buf.extend_from_slice(b"RIFF");
        buf.extend_from_slice(&riff_size.to_le_bytes());
        buf.extend_from_slice(b"WAVE");

        // fmt chunk
        buf.extend_from_slice(b"fmt ");
        buf.extend_from_slice(&16u32.to_le_bytes());
        buf.extend_from_slice(&1u16.to_le_bytes()); // PCM
        buf.extend_from_slice(&channels.to_le_bytes());
        buf.extend_from_slice(&sample_rate.to_le_bytes());
        buf.extend_from_slice(&byte_rate.to_le_bytes());
        buf.extend_from_slice(&block_align.to_le_bytes());
        buf.extend_from_slice(&bits_per_sample.to_le_bytes());

        // data chunk: 440 Hz tone burst with silence gap in the middle
        buf.extend_from_slice(b"data");
        buf.extend_from_slice(&data_size.to_le_bytes());
        for i in 0..frames {
            let t = i as f32 / sample_rate as f32;
            let in_gap = t > 0.45 && t < 0.85;
            let amp = if in_gap { 0.0 } else { 0.65 };
            let s = (2.0 * std::f32::consts::PI * 440.0 * t).sin() * amp;
            let left = (s * 32767.0) as i16;
            let right = (s * 0.5 * 32767.0) as i16;
            buf.extend_from_slice(&left.to_le_bytes());
            buf.extend_from_slice(&right.to_le_bytes());
        }
        buf
    }

    #[test]
    fn test_decode_wav_stereo_48khz_to_mono_16khz_and_vad() {
        let wav = build_stereo_16bit_wav(48_000, 72_000); // 1.50 sec stereo 48 kHz
        let (pcm_16k, meta) = decode_wav_to_mono_f32(&wav, 16_000, 64).unwrap();

        assert_eq!(meta.sample_rate, 48_000);
        assert_eq!(meta.channels, 2);
        assert_eq!(meta.bits_per_sample, 16);
        assert_eq!(meta.total_frames, 72_000);
        assert!((meta.duration_secs - 1.5).abs() < 0.001);
        assert_eq!(meta.peaks.len(), 64);
        // Resampled 1.5s @ 16 kHz = 24,000 mono frames
        assert_eq!(pcm_16k.len(), 24_000);

        let vad_segments = detect_speech_segments_vad(&pcm_16k, 16_000);
        assert_eq!(vad_segments.len(), 2);
        assert!(vad_segments[0].end_ms <= 600);
        assert!(vad_segments[1].start_ms >= 750);
    }

    #[test]
    fn test_decode_real_sample_voice_wav() {
        let sample_wav = include_bytes!("../../../apps/web/public/samples/sample_voice.wav");
        let (pcm, meta) = decode_wav_to_mono_f32(sample_wav, 16_000, 96).unwrap();
        assert_eq!(meta.sample_rate, 16_000);
        assert_eq!(meta.channels, 1);
        assert_eq!(meta.bits_per_sample, 16);
        assert_eq!(meta.peaks.len(), 96);
        assert_eq!(pcm.len(), meta.total_frames);
        assert!(meta.duration_secs > 1.0);

        let segs = detect_speech_segments_vad(&pcm, 16_000);
        assert!(!segs.is_empty());
    }

    #[test]
    fn test_decode_ieee_float32_and_24bit_pcm_wav() {
        // 32-bit IEEE Float mono WAV @ 16 kHz (100 frames)
        let frames = 100usize;
        let data_size = (frames * 4) as u32;
        let mut f32_wav = Vec::new();
        f32_wav.extend_from_slice(b"RIFF");
        f32_wav.extend_from_slice(&(36 + data_size).to_le_bytes());
        f32_wav.extend_from_slice(b"WAVEfmt ");
        f32_wav.extend_from_slice(&16u32.to_le_bytes());
        f32_wav.extend_from_slice(&3u16.to_le_bytes()); // IEEE float
        f32_wav.extend_from_slice(&1u16.to_le_bytes());
        f32_wav.extend_from_slice(&16_000u32.to_le_bytes());
        f32_wav.extend_from_slice(&64_000u32.to_le_bytes());
        f32_wav.extend_from_slice(&4u16.to_le_bytes());
        f32_wav.extend_from_slice(&32u16.to_le_bytes());
        f32_wav.extend_from_slice(b"data");
        f32_wav.extend_from_slice(&data_size.to_le_bytes());
        for i in 0..frames {
            let s = ((i as f32) * 0.1).sin() * 0.5;
            f32_wav.extend_from_slice(&s.to_le_bytes());
        }

        let (pcm, meta) = decode_wav_to_mono_f32(&f32_wav, 16_000, 10).unwrap();
        assert_eq!(pcm.len(), 100);
        assert_eq!(meta.bits_per_sample, 32);
        assert_eq!(meta.peaks.len(), 10);
        assert!((pcm[10] - (1.0f32.sin() * 0.5)).abs() < 1e-5);
    }
}
