use crate::types::{deserialize_u64_lenient, CoreError};
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};

/// Timestamped subtitle / transcription cue segment (`ARCHITECTURE.md` Section 2.1 & 3.9).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct SubtitleSegment {
    #[serde(default)]
    pub index: usize,
    #[serde(deserialize_with = "deserialize_u64_lenient")]
    pub start_ms: u64,
    #[serde(deserialize_with = "deserialize_u64_lenient")]
    pub end_ms: u64,
    pub text: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub confidence: Option<f32>,
}

/// Logical chapter boundary detected in a transcript (`ARCHITECTURE.md` Section 3.10).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct TranscriptChapter {
    pub title: String,
    pub start_ms: u64,
    pub end_ms: u64,
}

/// Structured transcript analytics, executive summary, key takeaways, and chapters.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct TranscriptSummaryResult {
    pub clean_text: String,
    pub summary: String,
    pub key_points: Vec<String>,
    pub word_count: usize,
    pub duration_secs: f64,
    pub estimated_wpm: f64,
    pub chapters: Vec<TranscriptChapter>,
}

/// Formats `SubtitleSegment` items into `.srt`, `.vtt` (WebVTT), or plain `.txt` with signed
/// millisecond offset shifting and smart word-boundary line wrapping.
pub fn format_subtitles(
    segments: &[SubtitleSegment],
    format: &str,
    offset_ms: i64,
    max_chars_per_line: usize,
) -> Result<String, CoreError> {
    let fmt = format.trim().trim_start_matches('.').to_ascii_lowercase();
    let line_limit = if max_chars_per_line == 0 {
        42
    } else {
        max_chars_per_line.max(8)
    };

    match fmt.as_str() {
        "srt" => {
            let mut blocks: Vec<String> = Vec::with_capacity(segments.len());
            let mut cue_num = 1usize;
            for seg in segments {
                let cleaned = normalize_inline_whitespace(&seg.text);
                if cleaned.is_empty() {
                    continue;
                }
                let (start, end) = shift_timestamps(seg.start_ms, seg.end_ms, offset_ms);
                let wrapped = wrap_subtitle_lines(&cleaned, line_limit);
                blocks.push(format!(
                    "{}\n{} --> {}\n{}",
                    cue_num,
                    format_timestamp_ms(start, ','),
                    format_timestamp_ms(end, ','),
                    wrapped
                ));
                cue_num += 1;
            }
            let mut out = blocks.join("\n\n");
            if !out.is_empty() {
                out.push('\n');
            }
            Ok(out)
        }
        "vtt" | "webvtt" => {
            let mut out = String::from("WEBVTT\n");
            let mut cue_num = 1usize;
            for seg in segments {
                let cleaned = normalize_inline_whitespace(&seg.text);
                if cleaned.is_empty() {
                    continue;
                }
                let (start, end) = shift_timestamps(seg.start_ms, seg.end_ms, offset_ms);
                let wrapped = wrap_subtitle_lines(&cleaned, line_limit);
                out.push_str(&format!(
                    "\n{}\n{} --> {}\n{}\n",
                    cue_num,
                    format_timestamp_ms(start, '.'),
                    format_timestamp_ms(end, '.'),
                    wrapped
                ));
                cue_num += 1;
            }
            Ok(out)
        }
        "txt" | "text" => {
            let mut parts: Vec<String> = Vec::with_capacity(segments.len());
            for seg in segments {
                let cleaned = normalize_inline_whitespace(&seg.text);
                if !cleaned.is_empty() {
                    parts.push(cleaned);
                }
            }
            Ok(parts.join(" "))
        }
        other => Err(CoreError::SubtitleError(format!(
            "Unsupported subtitle format '{}': expected srt, vtt, or txt",
            other
        ))),
    }
}

/// Analyzes timestamped transcript segments to extract clean text, executive summary,
/// top ranked key points, word count, speaking rate (WPM), and timestamped chapters.
pub fn summarize_transcript(
    segments: &[SubtitleSegment],
    max_key_points: usize,
) -> TranscriptSummaryResult {
    let target_kp = if max_key_points == 0 {
        5
    } else {
        max_key_points
    };

    let non_empty: Vec<(u64, u64, String)> = segments
        .iter()
        .filter_map(|s| {
            let t = normalize_inline_whitespace(&s.text);
            if t.is_empty() {
                None
            } else {
                Some((s.start_ms, s.end_ms.max(s.start_ms), t))
            }
        })
        .collect();

    if non_empty.is_empty() {
        return TranscriptSummaryResult {
            clean_text: String::new(),
            summary: String::new(),
            key_points: Vec::new(),
            word_count: 0,
            duration_secs: 0.0,
            estimated_wpm: 0.0,
            chapters: Vec::new(),
        };
    }

    let clean_text = non_empty
        .iter()
        .map(|(_, _, t)| t.as_str())
        .collect::<Vec<_>>()
        .join(" ");

    let word_count = clean_text.split_whitespace().count();
    let max_end_ms = non_empty.iter().map(|(_, e, _)| *e).max().unwrap_or(0);
    let min_start_ms = non_empty.iter().map(|(s, _, _)| *s).min().unwrap_or(0);
    let active_span_ms = max_end_ms.max(min_start_ms);
    let duration_secs = ((active_span_ms as f64) / 1000.0 * 1000.0).round() / 1000.0;
    let speaking_span_secs = ((max_end_ms.saturating_sub(min_start_ms)) as f64) / 1000.0;
    let estimated_wpm = if speaking_span_secs >= 0.5 {
        (((word_count as f64 / speaking_span_secs) * 60.0) * 10.0).round() / 10.0
    } else if duration_secs >= 0.5 {
        (((word_count as f64 / duration_secs) * 60.0) * 10.0).round() / 10.0
    } else {
        0.0
    };

    // Split clean_text into candidate sentences (falling back to segment boundaries if unpunctuated)
    let mut sentences = split_into_sentences(&clean_text);
    if sentences.len() < 2 && non_empty.len() > 1 {
        sentences = non_empty.iter().map(|(_, _, t)| t.clone()).collect();
    }

    // Build term frequency table excluding common EN/FR stopwords
    let stopwords = stopword_set();
    let mut term_freq: HashMap<String, usize> = HashMap::new();
    for word in clean_text.split_whitespace() {
        let token = clean_token(word);
        if token.len() >= 3 && !stopwords.contains(token.as_str()) {
            *term_freq.entry(token).or_insert(0) += 1;
        }
    }

    // Score each sentence by term salience, numeric facts, and lead-sentence bonus
    let mut scored: Vec<(usize, f64, String)> = sentences
        .into_iter()
        .enumerate()
        .map(|(idx, sent)| {
            let words: Vec<&str> = sent.split_whitespace().collect();
            let w_len = words.len();
            let mut score = 0.0f64;
            for w in &words {
                let tok = clean_token(w);
                if let Some(&tf) = term_freq.get(&tok) {
                    score += (tf as f64).ln_1p() + 1.0;
                }
                if w.chars().any(|c| c.is_ascii_digit()) {
                    score += 1.25;
                }
            }
            if idx == 0 {
                score *= 1.15;
            }
            let norm = (w_len as f64).sqrt().max(1.5);
            let length_penalty = if w_len < 4 { 0.45 } else { 1.0 };
            (idx, (score / norm) * length_penalty, sent)
        })
        .collect();

    scored.sort_by(|a, b| b.1.partial_cmp(&a.1).unwrap_or(std::cmp::Ordering::Equal));

    // Top 2 sentences in chronological order form the executive summary
    let mut summary_indices: Vec<usize> = scored.iter().take(2).map(|(i, _, _)| *i).collect();
    summary_indices.sort_unstable();
    let summary = scored
        .iter()
        .filter(|(i, _, _)| summary_indices.contains(i))
        .map(|(i, _, s)| (*i, s.as_str()))
        .collect::<std::collections::BTreeMap<usize, &str>>()
        .into_values()
        .collect::<Vec<_>>()
        .join(" ");

    // Top N key points in chronological order
    let mut kp_items: Vec<(usize, String)> = scored
        .into_iter()
        .take(target_kp)
        .map(|(i, _, s)| (i, s))
        .collect();
    kp_items.sort_by_key(|(i, _)| *i);
    let key_points: Vec<String> = kp_items.into_iter().map(|(_, s)| s).collect();

    // Detect timestamped chapters based on pause gaps (>= 1.8s) or 30s intervals
    let chapters = build_chapters(&non_empty);

    TranscriptSummaryResult {
        clean_text,
        summary,
        key_points,
        word_count,
        duration_secs,
        estimated_wpm,
        chapters,
    }
}

fn build_chapters(segments: &[(u64, u64, String)]) -> Vec<TranscriptChapter> {
    let mut chapters = Vec::new();
    if segments.is_empty() {
        return chapters;
    }

    let mut ch_start = segments[0].0;
    let mut ch_end = segments[0].1;
    let mut ch_texts: Vec<&str> = vec![segments[0].2.as_str()];

    for window in segments.windows(2) {
        let (_, prev_end, _) = &window[0];
        let (curr_start, curr_end, curr_text) = &window[1];
        let gap_ms = curr_start.saturating_sub(*prev_end);
        let span_ms = curr_end.saturating_sub(ch_start);

        if (gap_ms >= 1800 && span_ms >= 3000) || span_ms >= 30_000 {
            chapters.push(TranscriptChapter {
                title: derive_chapter_title(&ch_texts, chapters.len() + 1),
                start_ms: ch_start,
                end_ms: ch_end,
            });
            ch_start = *curr_start;
            ch_end = *curr_end;
            ch_texts.clear();
            ch_texts.push(curr_text.as_str());
        } else {
            ch_end = ch_end.max(*curr_end);
            ch_texts.push(curr_text.as_str());
        }
    }

    chapters.push(TranscriptChapter {
        title: derive_chapter_title(&ch_texts, chapters.len() + 1),
        start_ms: ch_start,
        end_ms: ch_end,
    });

    chapters
}

fn derive_chapter_title(texts: &[&str], index: usize) -> String {
    let joined = texts.join(" ");
    let words: Vec<&str> = joined.split_whitespace().take(6).collect();
    if words.is_empty() {
        return format!("Chapter {}", index);
    }
    let mut title = words.join(" ");
    title = title
        .trim_matches(|c: char| matches!(c, '.' | ',' | ';' | ':' | '!' | '?'))
        .to_string();
    if title.chars().count() > 48 {
        title = title.chars().take(45).collect::<String>() + "...";
    }
    if title.is_empty() {
        format!("Chapter {}", index)
    } else {
        title
    }
}

fn shift_timestamps(start_ms: u64, end_ms: u64, offset_ms: i64) -> (u64, u64) {
    let shifted_start = (start_ms as i64 + offset_ms).max(0) as u64;
    let shifted_end = (end_ms as i64 + offset_ms).max(shifted_start as i64) as u64;
    (shifted_start, shifted_end)
}

fn format_timestamp_ms(total_ms: u64, ms_sep: char) -> String {
    let ms = total_ms % 1000;
    let total_secs = total_ms / 1000;
    let secs = total_secs % 60;
    let total_mins = total_secs / 60;
    let mins = total_mins % 60;
    let hours = total_mins / 60;
    format!(
        "{:02}:{:02}:{:02}{}{:03}",
        hours, mins, secs, ms_sep, ms
    )
}

fn normalize_inline_whitespace(text: &str) -> String {
    text.split_whitespace().collect::<Vec<_>>().join(" ")
}

fn wrap_subtitle_lines(text: &str, max_chars: usize) -> String {
    let mut lines: Vec<String> = Vec::new();
    let mut current = String::new();

    for word in text.split_whitespace() {
        let word_len = word.chars().count();
        if current.is_empty() {
            if word_len <= max_chars {
                current.push_str(word);
            } else {
                // Hard-wrap single token exceeding max_chars
                let mut chunk = String::new();
                for ch in word.chars() {
                    chunk.push(ch);
                    if chunk.chars().count() >= max_chars {
                        lines.push(chunk.clone());
                        chunk.clear();
                    }
                }
                current = chunk;
            }
        } else if current.chars().count() + 1 + word_len <= max_chars {
            current.push(' ');
            current.push_str(word);
        } else {
            lines.push(current);
            current = word.to_string();
        }
    }

    if !current.is_empty() {
        lines.push(current);
    }
    lines.join("\n")
}

fn split_into_sentences(text: &str) -> Vec<String> {
    let mut sentences = Vec::new();
    let mut current = String::new();
    let chars: Vec<char> = text.chars().collect();

    for i in 0..chars.len() {
        let ch = chars[i];
        current.push(ch);
        if matches!(ch, '.' | '!' | '?') {
            // Avoid splitting decimal numbers like 16.0 or 0.00
            let prev_digit = i > 0 && chars[i - 1].is_ascii_digit();
            let next_digit = i + 1 < chars.len() && chars[i + 1].is_ascii_digit();
            if !(prev_digit && next_digit) {
                let trimmed = current.trim().to_string();
                if !trimmed.is_empty() {
                    sentences.push(trimmed);
                }
                current.clear();
            }
        }
    }

    let tail = current.trim().to_string();
    if !tail.is_empty() {
        sentences.push(tail);
    }
    sentences
}

fn clean_token(word: &str) -> String {
    word.chars()
        .filter(|c| c.is_alphanumeric())
        .collect::<String>()
        .to_lowercase()
}

fn stopword_set() -> HashSet<&'static str> {
    [
        "the", "and", "for", "that", "this", "with", "from", "are", "was", "were", "have", "has",
        "had", "not", "but", "you", "your", "our", "can", "will", "into", "onto", "about", "than",
        "then", "them", "they", "their", "there", "here", "what", "when", "where", "which", "who",
        "how", "all", "any", "both", "each", "more", "most", "other", "some", "such", "only",
        "very", "just", "also", "les", "des", "une", "dans", "pour", "avec", "sur", "par", "plus",
        "pas", "que", "qui", "est", "sont", "nous", "vous", "aux", "ces", "cette", "comme", "tout",
    ]
    .into_iter()
    .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sample_segments() -> Vec<SubtitleSegment> {
        vec![
            SubtitleSegment {
                index: 1,
                start_ms: 0,
                end_ms: 2800,
                text: "Welcome to Alkyvo Hybrid Media Studio powered by Rust and WebGPU."
                    .to_string(),
                confidence: Some(0.98),
            },
            SubtitleSegment {
                index: 2,
                start_ms: 5200,
                end_ms: 8400,
                text: "Over 80 percent of audio and vision pipelines run locally at 0 EUR server cost."
                    .to_string(),
                confidence: Some(0.96),
            },
        ]
    }

    #[test]
    fn test_srt_vtt_txt_formatting_and_wrapping() {
        let segs = sample_segments();

        let srt = format_subtitles(&segs, "srt", 500, 36).unwrap();
        assert!(srt.contains("1\n00:00:00,500 --> 00:00:03,300\n"));
        assert!(srt.contains("2\n00:00:05,700 --> 00:00:08,900\n"));
        for line in srt.lines() {
            if !line.contains("-->") {
                assert!(line.chars().count() <= 36);
            }
        }

        let vtt = format_subtitles(&segs, "vtt", -200, 42).unwrap();
        assert!(vtt.starts_with("WEBVTT\n"));
        assert!(vtt.contains("00:00:00.000 --> 00:00:02.600"));
        assert!(vtt.contains("00:00:05.000 --> 00:00:08.200"));

        let txt = format_subtitles(&segs, "txt", 0, 42).unwrap();
        assert!(txt.contains("Welcome to Alkyvo"));
        assert!(txt.contains("0 EUR server cost."));

        assert!(format_subtitles(&segs, "ass", 0, 42).is_err());
    }

    #[test]
    fn test_summarize_transcript_analytics_and_chapters() {
        let segs = sample_segments();
        let res = summarize_transcript(&segs, 3);
        assert!(res.word_count >= 24);
        assert!((res.duration_secs - 8.4).abs() < 0.01);
        assert!(res.estimated_wpm > 100.0);
        assert!(!res.summary.is_empty());
        assert_eq!(res.key_points.len(), 2);
        // Pause gap between 2800ms and 5200ms is 2400ms, first chapter span is 2800ms (<3000ms),
        // let's check at least 1 valid chapter covering 0..8400ms:
        assert!(!res.chapters.is_empty());
        assert_eq!(res.chapters.first().unwrap().start_ms, 0);
        assert_eq!(res.chapters.last().unwrap().end_ms, 8400);
    }

    #[test]
    fn test_subtitle_segment_deserializes_without_optional_fields() {
        let raw = r#"[{"start_ms": 120.4, "end_ms": 1980.8, "text": "Hello WebAssembly"}]"#;
        let parsed: Vec<SubtitleSegment> = serde_json::from_str(raw).unwrap();
        assert_eq!(parsed.len(), 1);
        assert_eq!(parsed[0].index, 0);
        assert_eq!(parsed[0].start_ms, 120);
        assert_eq!(parsed[0].end_ms, 1981);
        assert_eq!(parsed[0].confidence, None);
    }
}
