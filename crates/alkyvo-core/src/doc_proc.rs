use miniz_oxide::inflate::{decompress_to_vec, decompress_to_vec_zlib};
use serde::{Deserialize, Serialize};
use std::collections::HashSet;

/// Structured table extracted from raw OCR/PDF/text layout.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ExtractedTable {
    pub headers: Vec<String>,
    pub rows: Vec<Vec<String>>,
}

/// Normalized monetary amount and ISO currency code.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ExtractedAmount {
    pub raw: String,
    pub value: f64,
    pub currency: String,
}

/// Key-value metadata pair (`Key: Value`) detected in document headers/footers.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct KeyValuePair {
    pub key: String,
    pub value: String,
}

/// Quantitative document text & table statistics.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct DocumentStats {
    pub char_count: usize,
    pub word_count: usize,
    pub line_count: usize,
    pub table_count: usize,
}

/// Complete structured document intelligence output (`ARCHITECTURE.md` Section 3.11).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct StructuredDocumentResult {
    pub clean_markdown: String,
    pub csv: String,
    pub tables: Vec<ExtractedTable>,
    pub amounts: Vec<ExtractedAmount>,
    pub dates: Vec<String>,
    pub emails: Vec<String>,
    pub urls: Vec<String>,
    pub key_values: Vec<KeyValuePair>,
    pub summary: String,
    pub stats: DocumentStats,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum DelimKind {
    Pipe,
    Tab,
    Semicolon,
    MultiSpace,
}

#[derive(Debug, Clone)]
enum ParsedLine {
    Blank,
    TableDivider,
    TableRow { kind: DelimKind, cells: Vec<String> },
    Text,
}

/// Parses raw OCR / PDF text into clean Markdown, RFC-4180 CSV, structured tables,
/// monetary amounts, ISO/European dates, emails, URLs, key-value metadata, and summary.
pub fn extract_structured_document(raw_text: &str) -> StructuredDocumentResult {
    let normalized = raw_text.replace("\r\n", "\n").replace('\r', "\n");
    let char_count = normalized.chars().count();
    let word_count = normalized.split_whitespace().count();
    let raw_lines: Vec<&str> = if normalized.is_empty() {
        Vec::new()
    } else {
        normalized.lines().collect()
    };
    let line_count = raw_lines.len();

    let classified: Vec<ParsedLine> = raw_lines.iter().map(|l| classify_line(l)).collect();

    // Group contiguous compatible TableRow sequences (>= 2 data rows) into ExtractedTable blocks
    let mut tables: Vec<ExtractedTable> = Vec::new();
    let mut md_lines: Vec<String> = Vec::new();
    let mut table_line_flags = vec![false; classified.len()];

    let mut idx = 0usize;
    let mut emitted_heading = false;

    while idx < classified.len() {
        if let ParsedLine::TableRow { kind, .. } = &classified[idx] {
            let block_kind = *kind;
            let mut end = idx;
            let mut data_rows: Vec<(usize, Vec<String>)> = Vec::new();

            while end < classified.len() {
                match &classified[end] {
                    ParsedLine::TableDivider if block_kind == DelimKind::Pipe => {
                        end += 1;
                    }
                    ParsedLine::TableRow { kind: k, cells } if *k == block_kind => {
                        let compatible = if let Some((_, first_cells)) = data_rows.first() {
                            if block_kind == DelimKind::Pipe || block_kind == DelimKind::Tab {
                                cells.len().abs_diff(first_cells.len()) <= 1
                            } else {
                                cells.len() == first_cells.len()
                            }
                        } else {
                            true
                        };
                        if compatible {
                            data_rows.push((end, cells.clone()));
                            end += 1;
                        } else {
                            break;
                        }
                    }
                    _ => break,
                }
            }

            if data_rows.len() >= 2 {
                for &(line_i, _) in &data_rows {
                    table_line_flags[line_i] = true;
                }
                let headers = data_rows[0].1.clone();
                let col_count = headers.len();
                let mut rows = Vec::with_capacity(data_rows.len() - 1);
                for (_, mut r) in data_rows.into_iter().skip(1) {
                    r.resize(col_count, String::new());
                    rows.push(r);
                }

                let table = ExtractedTable { headers, rows };
                if !md_lines.is_empty() && !md_lines.last().unwrap().is_empty() {
                    md_lines.push(String::new());
                }
                md_lines.push(render_markdown_table(&table));
                md_lines.push(String::new());
                tables.push(table);
                idx = end;
                continue;
            }
        }

        // Non-table line formatting into clean Markdown
        let trimmed = raw_lines[idx].trim();
        if trimmed.is_empty() {
            if !md_lines.last().map(|s| s.is_empty()).unwrap_or(true) {
                md_lines.push(String::new());
            }
        } else if trimmed.starts_with('#') {
            emitted_heading = true;
            md_lines.push(trimmed.to_string());
        } else if !emitted_heading && idx <= 2 && looks_like_title(trimmed) {
            emitted_heading = true;
            md_lines.push(format!("# {}", trimmed));
        } else if let Some(kv) = parse_key_value_line(trimmed) {
            md_lines.push(format!("- **{}**: {}", kv.key, kv.value));
        } else {
            md_lines.push(trimmed.to_string());
        }

        idx += 1;
    }

    while md_lines.last().map(|s| s.is_empty()).unwrap_or(false) {
        md_lines.pop();
    }
    let clean_markdown = md_lines.join("\n");
    let csv = render_tables_to_csv(&tables);

    // Extract Key-Value pairs from non-table lines
    let mut key_values: Vec<KeyValuePair> = Vec::new();
    for (i, &line) in raw_lines.iter().enumerate() {
        if table_line_flags[i] {
            continue;
        }
        if let Some(kv) = parse_key_value_line(line.trim()) {
            key_values.push(kv);
        }
    }

    let amounts = extract_amounts(&normalized);
    let dates = extract_dates(&normalized);
    let emails = extract_emails(&normalized);
    let urls = extract_urls(&normalized);

    let stats = DocumentStats {
        char_count,
        word_count,
        line_count,
        table_count: tables.len(),
    };

    let summary = build_document_summary(&raw_lines, &tables, &amounts, &dates, &key_values);

    StructuredDocumentResult {
        clean_markdown,
        csv,
        tables,
        amounts,
        dates,
        emails,
        urls,
        key_values,
        summary,
        stats,
    }
}

/// Pure-Rust PDF 1.x text stream scanner supporting both uncompressed and `FlateDecode` (zlib/deflate)
/// content streams (`miniz_oxide`), decoding `Tj`, `TJ`, `'`, `"` string & hex operators and
/// reconstructing line breaks across `T*`, `Td`, `TD`, and `Tm`.
pub fn extract_text_from_pdf_bytes(pdf_bytes: &[u8]) -> String {
    if pdf_bytes.is_empty() {
        return String::new();
    }

    // If caller passed plain UTF-8 text rather than a %PDF binary, return it cleanly
    if !pdf_bytes.starts_with(b"%PDF") {
        if let Ok(plain) = std::str::from_utf8(pdf_bytes) {
            return plain.trim().to_string();
        }
    }

    let mut extracted_streams: Vec<String> = Vec::new();
    let mut cursor = 0usize;

    while let Some(stream_kw_rel) = find_subslice(&pdf_bytes[cursor..], b"stream") {
        let kw_pos = cursor + stream_kw_rel;

        // Ensure "stream" is not the suffix of "endstream"
        if kw_pos >= 3 && &pdf_bytes[kw_pos - 3..kw_pos] == b"end" {
            cursor = kw_pos + 6;
            continue;
        }

        // Advance past "stream" + optional spaces + (\r\n | \n | \r)
        let mut data_start = kw_pos + 6;
        while data_start < pdf_bytes.len() && pdf_bytes[data_start] == b' ' {
            data_start += 1;
        }
        if data_start + 1 < pdf_bytes.len()
            && pdf_bytes[data_start] == b'\r'
            && pdf_bytes[data_start + 1] == b'\n'
        {
            data_start += 2;
        } else if data_start < pdf_bytes.len()
            && (pdf_bytes[data_start] == b'\n' || pdf_bytes[data_start] == b'\r')
        {
            data_start += 1;
        } else {
            cursor = kw_pos + 6;
            continue;
        }

        let Some(end_rel) = find_subslice(&pdf_bytes[data_start..], b"endstream") else {
            break;
        };
        let mut data_end = data_start + end_rel;
        cursor = data_end + 9;

        // Inspect preceding object dictionary (up to 320 bytes before `stream`)
        let dict_start = kw_pos.saturating_sub(320);
        let dict_bytes = &pdf_bytes[dict_start..kw_pos];
        if contains_any_subslice(
            dict_bytes,
            &[b"/Subtype /Image", b"/Subtype/Image", b"/Type /XRef", b"/Type/XRef", b"/FontFile"],
        ) {
            continue;
        }

        let is_flate = contains_any_subslice(dict_bytes, &[b"/FlateDecode", b"/Fl ", b"/Fl\n", b"/Fl/"]);

        // Trim trailing EOL before `endstream`
        if data_end >= data_start + 2
            && pdf_bytes[data_end - 2] == b'\r'
            && pdf_bytes[data_end - 1] == b'\n'
        {
            data_end -= 2;
        } else if data_end > data_start
            && (pdf_bytes[data_end - 1] == b'\n' || pdf_bytes[data_end - 1] == b'\r')
        {
            data_end -= 1;
        }

        let raw_stream = &pdf_bytes[data_start..data_end];
        let decoded_cow: Option<Vec<u8>> = if is_flate {
            decompress_to_vec_zlib(raw_stream)
                .or_else(|_| decompress_to_vec(raw_stream))
                .ok()
        } else if raw_stream.len() >= 2
            && raw_stream[0] == 0x78
            && matches!(raw_stream[1], 0x01 | 0x5E | 0x9C | 0xDA)
        {
            decompress_to_vec_zlib(raw_stream)
                .ok()
                .or_else(|| Some(raw_stream.to_vec()))
        } else {
            Some(raw_stream.to_vec())
        };

        if let Some(content) = decoded_cow {
            let page_text = parse_pdf_content_stream(&content);
            if !page_text.trim().is_empty() {
                extracted_streams.push(page_text);
            }
        }
    }

    extracted_streams.join("\n\n").trim().to_string()
}

#[derive(Debug, Clone)]
enum PdfOperand {
    Number(f64),
    Str(String),
    Array(Vec<PdfOperand>),
}

fn parse_pdf_content_stream(stream: &[u8]) -> String {
    let mut out = String::new();
    let mut operands: Vec<PdfOperand> = Vec::new();
    let mut in_bt = false;
    let mut has_bt = find_subslice(stream, b"BT").is_some();
    if !has_bt {
        // Allow content fragments that omit explicit BT/ET wrappers
        has_bt = false;
        in_bt = true;
    }

    let mut last_tm_y: Option<f64> = None;
    let mut last_tm_x: Option<f64> = None;
    let mut current_line_has_chars = false;

    let mut i = 0usize;
    while i < stream.len() {
        let b = stream[i];
        // Skip whitespace
        if b.is_ascii_whitespace() || b == 0 {
            i += 1;
            continue;
        }
        // Skip comments `% ... EOL`
        if b == b'%' {
            while i < stream.len() && stream[i] != b'\n' && stream[i] != b'\r' {
                i += 1;
            }
            continue;
        }
        // Skip dictionary `<< ... >>` or hex string `<...>`
        if b == b'<' {
            if i + 1 < stream.len() && stream[i + 1] == b'<' {
                i += 2;
                let mut depth = 1usize;
                while i < stream.len() && depth > 0 {
                    if i + 1 < stream.len() && stream[i] == b'<' && stream[i + 1] == b'<' {
                        depth += 1;
                        i += 2;
                    } else if i + 1 < stream.len() && stream[i] == b'>' && stream[i + 1] == b'>' {
                        depth -= 1;
                        i += 2;
                    } else {
                        i += 1;
                    }
                }
                continue;
            } else {
                let (hex_str, next_i) = read_pdf_hex_string(stream, i);
                operands.push(PdfOperand::Str(hex_str));
                i = next_i;
                continue;
            }
        }
        // Literal string `(...)`
        if b == b'(' {
            let (lit_str, next_i) = read_pdf_literal_string(stream, i);
            operands.push(PdfOperand::Str(lit_str));
            i = next_i;
            continue;
        }
        // Array `[ ... ]` (e.g. for TJ)
        if b == b'[' {
            let (arr, next_i) = read_pdf_array(stream, i);
            operands.push(PdfOperand::Array(arr));
            i = next_i;
            continue;
        }
        // Name `/F1` -> skip operand token
        if b == b'/' {
            i += 1;
            while i < stream.len() && !is_pdf_delimiter_or_ws(stream[i]) {
                i += 1;
            }
            continue;
        }

        // Read number or operator token
        let start = i;
        if b == b'\'' || b == b'"' {
            i += 1;
        } else {
            while i < stream.len() && !is_pdf_delimiter_or_ws(stream[i]) {
                i += 1;
            }
        }
        if i == start {
            i += 1;
            continue;
        }

        let token = std::str::from_utf8(&stream[start..i]).unwrap_or("");
        if let Ok(num) = token.parse::<f64>() {
            operands.push(PdfOperand::Number(num));
            continue;
        }

        // Handle PDF operators
        match token {
            "BT" => {
                in_bt = true;
                last_tm_y = None;
                last_tm_x = None;
                operands.clear();
            }
            "ET" => {
                if has_bt {
                    in_bt = false;
                }
                if current_line_has_chars && !out.ends_with('\n') {
                    out.push('\n');
                    current_line_has_chars = false;
                }
                operands.clear();
            }
            "T*" if in_bt => {
                out.push('\n');
                current_line_has_chars = false;
                operands.clear();
            }
            "Td" | "TD" if in_bt => {
                if operands.len() >= 2 {
                    let ty = match &operands[operands.len() - 1] {
                        PdfOperand::Number(v) => *v,
                        _ => 0.0,
                    };
                    let tx = match &operands[operands.len() - 2] {
                        PdfOperand::Number(v) => *v,
                        _ => 0.0,
                    };
                    if ty.abs() > 0.5 {
                        if current_line_has_chars {
                            out.push('\n');
                            current_line_has_chars = false;
                        }
                    } else if tx > 8.0 && current_line_has_chars && !out.ends_with(' ') {
                        out.push(' ');
                    }
                }
                operands.clear();
            }
            "Tm" if in_bt => {
                if operands.len() >= 6 {
                    let e = match &operands[operands.len() - 2] {
                        PdfOperand::Number(v) => *v,
                        _ => 0.0,
                    };
                    let f = match &operands[operands.len() - 1] {
                        PdfOperand::Number(v) => *v,
                        _ => 0.0,
                    };
                    if let Some(prev_y) = last_tm_y {
                        if (f - prev_y).abs() > 1.5 {
                            if current_line_has_chars {
                                out.push('\n');
                                current_line_has_chars = false;
                            }
                        } else if let Some(prev_x) = last_tm_x {
                            if e - prev_x > 10.0 && current_line_has_chars && !out.ends_with(' ') {
                                out.push(' ');
                            }
                        }
                    }
                    last_tm_x = Some(e);
                    last_tm_y = Some(f);
                }
                operands.clear();
            }
            "Tj" if in_bt => {
                if let Some(PdfOperand::Str(s)) = operands.pop() {
                    if !s.is_empty() {
                        out.push_str(&s);
                        current_line_has_chars = true;
                    }
                }
                operands.clear();
            }
            "'" | "\"" if in_bt => {
                out.push('\n');
                current_line_has_chars = false;
                if let Some(PdfOperand::Str(s)) = operands.pop() {
                    if !s.is_empty() {
                        out.push_str(&s);
                        current_line_has_chars = true;
                    }
                }
                operands.clear();
            }
            "TJ" if in_bt => {
                if let Some(PdfOperand::Array(items)) = operands.pop() {
                    for item in items {
                        match item {
                            PdfOperand::Str(s) => {
                                if !s.is_empty() {
                                    out.push_str(&s);
                                    current_line_has_chars = true;
                                }
                            }
                            PdfOperand::Number(kern) => {
                                if kern < -180.0
                                    && current_line_has_chars
                                    && !out.ends_with(' ')
                                    && !out.ends_with('\n')
                                {
                                    out.push(' ');
                                }
                            }
                            _ => {}
                        }
                    }
                }
                operands.clear();
            }
            _ => {
                operands.clear();
            }
        }
    }

    out
}

fn read_pdf_literal_string(bytes: &[u8], start_idx: usize) -> (String, usize) {
    let mut i = start_idx + 1; // skip opening '('
    let mut depth = 1usize;
    let mut raw_bytes: Vec<u8> = Vec::new();

    while i < bytes.len() && depth > 0 {
        let b = bytes[i];
        if b == b'\\' {
            i += 1;
            if i >= bytes.len() {
                break;
            }
            match bytes[i] {
                b'n' => {
                    raw_bytes.push(b'\n');
                    i += 1;
                }
                b'r' => {
                    raw_bytes.push(b'\n');
                    i += 1;
                }
                b't' => {
                    raw_bytes.push(b'\t');
                    i += 1;
                }
                b'b' => {
                    raw_bytes.push(0x08);
                    i += 1;
                }
                b'f' => {
                    raw_bytes.push(0x0C);
                    i += 1;
                }
                b'(' => {
                    raw_bytes.push(b'(');
                    i += 1;
                }
                b')' => {
                    raw_bytes.push(b')');
                    i += 1;
                }
                b'\\' => {
                    raw_bytes.push(b'\\');
                    i += 1;
                }
                b'\r' => {
                    i += 1;
                    if i < bytes.len() && bytes[i] == b'\n' {
                        i += 1;
                    }
                }
                b'\n' => {
                    i += 1;
                }
                c if (b'0'..=b'7').contains(&c) => {
                    let mut oct_val = (c - b'0') as u32;
                    i += 1;
                    for _ in 0..2 {
                        if i < bytes.len() && (b'0'..=b'7').contains(&bytes[i]) {
                            oct_val = oct_val * 8 + ((bytes[i] - b'0') as u32);
                            i += 1;
                        } else {
                            break;
                        }
                    }
                    raw_bytes.push((oct_val & 0xFF) as u8);
                }
                other => {
                    raw_bytes.push(other);
                    i += 1;
                }
            }
        } else if b == b'(' {
            depth += 1;
            raw_bytes.push(b'(');
            i += 1;
        } else if b == b')' {
            depth -= 1;
            if depth > 0 {
                raw_bytes.push(b')');
            }
            i += 1;
        } else {
            raw_bytes.push(b);
            i += 1;
        }
    }

    (decode_pdf_bytes_to_string(&raw_bytes), i)
}

fn read_pdf_hex_string(bytes: &[u8], start_idx: usize) -> (String, usize) {
    let mut i = start_idx + 1; // skip '<'
    let mut nibbles: Vec<u8> = Vec::new();

    while i < bytes.len() && bytes[i] != b'>' {
        let b = bytes[i];
        if let Some(n) = hex_nibble(b) {
            nibbles.push(n);
        }
        i += 1;
    }
    if i < bytes.len() && bytes[i] == b'>' {
        i += 1;
    }
    if nibbles.len() % 2 == 1 {
        nibbles.push(0);
    }

    let mut raw = Vec::with_capacity(nibbles.len() / 2);
    for pair in nibbles.chunks_exact(2) {
        raw.push((pair[0] << 4) | pair[1]);
    }
    (decode_pdf_bytes_to_string(&raw), i)
}

fn read_pdf_array(bytes: &[u8], start_idx: usize) -> (Vec<PdfOperand>, usize) {
    let mut i = start_idx + 1; // skip '['
    let mut items = Vec::new();

    while i < bytes.len() {
        let b = bytes[i];
        if b.is_ascii_whitespace() || b == 0 {
            i += 1;
            continue;
        }
        if b == b']' {
            i += 1;
            break;
        }
        if b == b'(' {
            let (s, next_i) = read_pdf_literal_string(bytes, i);
            items.push(PdfOperand::Str(s));
            i = next_i;
        } else if b == b'<' && (i + 1 >= bytes.len() || bytes[i + 1] != b'<') {
            let (s, next_i) = read_pdf_hex_string(bytes, i);
            items.push(PdfOperand::Str(s));
            i = next_i;
        } else {
            let s = i;
            while i < bytes.len() && !is_pdf_delimiter_or_ws(bytes[i]) {
                i += 1;
            }
            if i == s {
                i += 1;
            } else if let Ok(tok) = std::str::from_utf8(&bytes[s..i]) {
                if let Ok(num) = tok.parse::<f64>() {
                    items.push(PdfOperand::Number(num));
                }
            }
        }
    }

    (items, i)
}

fn decode_pdf_bytes_to_string(raw: &[u8]) -> String {
    if raw.len() >= 2 && raw[0] == 0xFE && raw[1] == 0xFF {
        let mut u16_units = Vec::with_capacity((raw.len() - 2) / 2);
        for pair in raw[2..].chunks_exact(2) {
            u16_units.push(u16::from_be_bytes([pair[0], pair[1]]));
        }
        return String::from_utf16_lossy(&u16_units);
    }
    if let Ok(utf8) = std::str::from_utf8(raw) {
        return utf8.to_string();
    }
    // WinAnsi / Latin-1 fallback (including 0x80 -> €)
    raw.iter()
        .map(|&b| match b {
            0x80 => '€',
            0x92 => '\'',
            0x93 | 0x94 => '"',
            0x96 | 0x97 => '-',
            other => other as char,
        })
        .collect()
}

fn hex_nibble(b: u8) -> Option<u8> {
    match b {
        b'0'..=b'9' => Some(b - b'0'),
        b'a'..=b'f' => Some(b - b'a' + 10),
        b'A'..=b'F' => Some(b - b'A' + 10),
        _ => None,
    }
}

fn is_pdf_delimiter_or_ws(b: u8) -> bool {
    b.is_ascii_whitespace()
        || b == 0
        || matches!(
            b,
            b'(' | b')' | b'<' | b'>' | b'[' | b']' | b'{' | b'}' | b'/' | b'%'
        )
}

fn find_subslice(haystack: &[u8], needle: &[u8]) -> Option<usize> {
    if needle.is_empty() || haystack.len() < needle.len() {
        return None;
    }
    haystack.windows(needle.len()).position(|w| w == needle)
}

fn contains_any_subslice(haystack: &[u8], needles: &[&[u8]]) -> bool {
    needles.iter().any(|n| find_subslice(haystack, n).is_some())
}

fn classify_line(line: &str) -> ParsedLine {
    let trimmed = line.trim();
    if trimmed.is_empty() {
        return ParsedLine::Blank;
    }

    // 1. Pipe-delimited table row or divider
    if trimmed.contains('|') {
        let mut inner = trimmed;
        if inner.starts_with('|') {
            inner = &inner[1..];
        }
        if inner.ends_with('|') {
            inner = &inner[..inner.len() - 1];
        }
        let cells: Vec<String> = inner.split('|').map(|c| c.trim().to_string()).collect();
        if cells.len() >= 2 {
            let is_divider = cells.iter().all(|c| {
                !c.is_empty() && c.chars().all(|ch| matches!(ch, '-' | ':' | ' '))
            });
            if is_divider {
                return ParsedLine::TableDivider;
            }
            return ParsedLine::TableRow {
                kind: DelimKind::Pipe,
                cells,
            };
        }
    }

    // 2. Tab-delimited table row
    if trimmed.contains('\t') {
        let cells: Vec<String> = trimmed
            .split('\t')
            .map(|c| c.trim().to_string())
            .collect();
        if cells.len() >= 2 && cells.iter().any(|c| !c.is_empty()) {
            return ParsedLine::TableRow {
                kind: DelimKind::Tab,
                cells,
            };
        }
    }

    // 3. Semicolon-delimited table row (avoid prose sentences)
    if trimmed.contains(';') && !trimmed.ends_with('.') {
        let cells: Vec<String> = trimmed.split(';').map(|c| c.trim().to_string()).collect();
        if cells.len() >= 2 && cells.iter().all(|c| c.len() <= 64) {
            return ParsedLine::TableRow {
                kind: DelimKind::Semicolon,
                cells,
            };
        }
    }

    // 4. Multi-space aligned columns (2+ spaces, excluding simple Key:  Value lines)
    if trimmed.contains("  ") && !trimmed.contains(": ") {
        let cells = split_multi_space(trimmed);
        if cells.len() >= 2 && cells.iter().all(|c| c.len() <= 56) {
            return ParsedLine::TableRow {
                kind: DelimKind::MultiSpace,
                cells,
            };
        }
    }

    ParsedLine::Text
}

fn split_multi_space(line: &str) -> Vec<String> {
    let mut cells = Vec::new();
    let mut current = String::new();
    let mut space_run = 0usize;

    for ch in line.chars() {
        if ch == ' ' {
            space_run += 1;
        } else {
            if space_run >= 2 {
                let c = current.trim().to_string();
                if !c.is_empty() {
                    cells.push(c);
                }
                current.clear();
            } else if space_run == 1 && !current.is_empty() {
                current.push(' ');
            }
            space_run = 0;
            current.push(ch);
        }
    }
    let tail = current.trim().to_string();
    if !tail.is_empty() {
        cells.push(tail);
    }
    cells
}

fn render_markdown_table(table: &ExtractedTable) -> String {
    let mut lines = Vec::with_capacity(table.rows.len() + 2);
    let esc = |s: &str| s.replace('|', "\\|");
    let header_row = format!(
        "| {} |",
        table
            .headers
            .iter()
            .map(|h| esc(h))
            .collect::<Vec<_>>()
            .join(" | ")
    );
    let divider_row = format!(
        "| {} |",
        vec!["---"; table.headers.len()].join(" | ")
    );
    lines.push(header_row);
    lines.push(divider_row);
    for row in &table.rows {
        lines.push(format!(
            "| {} |",
            row.iter()
                .map(|c| esc(c))
                .collect::<Vec<_>>()
                .join(" | ")
        ));
    }
    lines.join("\n")
}

fn render_tables_to_csv(tables: &[ExtractedTable]) -> String {
    if tables.is_empty() {
        return String::new();
    }
    let mut blocks = Vec::with_capacity(tables.len());
    for t in tables {
        let mut lines = Vec::with_capacity(t.rows.len() + 1);
        lines.push(
            t.headers
                .iter()
                .map(|c| csv_escape_cell(c))
                .collect::<Vec<_>>()
                .join(","),
        );
        for row in &t.rows {
            lines.push(
                row.iter()
                    .map(|c| csv_escape_cell(c))
                    .collect::<Vec<_>>()
                    .join(","),
            );
        }
        blocks.push(lines.join("\n"));
    }
    blocks.join("\n\n")
}

fn csv_escape_cell(cell: &str) -> String {
    if cell.contains(',') || cell.contains('"') || cell.contains('\n') {
        format!("\"{}\"", cell.replace('"', "\"\""))
    } else {
        cell.to_string()
    }
}

fn looks_like_title(line: &str) -> bool {
    if line.len() > 90 || line.contains('|') || line.contains(": ") {
        return false;
    }
    let alpha_chars: Vec<char> = line.chars().filter(|c| c.is_alphabetic()).collect();
    if alpha_chars.len() < 4 {
        return false;
    }
    let upper_count = alpha_chars.iter().filter(|c| c.is_uppercase()).count();
    upper_count * 10 >= alpha_chars.len() * 7
}

fn parse_key_value_line(trimmed: &str) -> Option<KeyValuePair> {
    if trimmed.contains('|') {
        return None;
    }
    let colon_pos = trimmed.find(':')?;
    let raw_key = trimmed[..colon_pos]
        .trim()
        .trim_start_matches(['-', '*', '•'])
        .trim()
        .trim_matches('*')
        .trim();
    let raw_val = trimmed[colon_pos + 1..].trim();

    if raw_key.is_empty()
        || raw_key.chars().count() > 48
        || raw_val.is_empty()
        || raw_val.chars().count() > 280
    {
        return None;
    }
    let first_ch = raw_key.chars().next()?;
    if !first_ch.is_alphanumeric() {
        return None;
    }
    let lower_key = raw_key.to_ascii_lowercase();
    if matches!(lower_key.as_str(), "http" | "https" | "mailto" | "ftp")
        || raw_key.chars().all(|c| c.is_ascii_digit())
    {
        return None;
    }

    Some(KeyValuePair {
        key: raw_key.to_string(),
        value: raw_val.to_string(),
    })
}

fn extract_amounts(text: &str) -> Vec<ExtractedAmount> {
    let mut results = Vec::new();
    let mut seen: HashSet<String> = HashSet::new();

    // Split text on pipes, tabs, semicolons, and newlines into clean segments, then scan word tokens
    for segment in text.split(['\n', '|', '\t', ';']) {
        let tokens: Vec<&str> = segment.split_whitespace().collect();
        let mut i = 0usize;
        while i < tokens.len() {
            let tok = trim_outer_punct(tokens[i]);

            // Case 1: Single combined token like "$250.00", "€1,250.50", "250.00€", "49.99$"
            if let Some(amt) = parse_combined_amount_token(tok) {
                let sig = format!("{}:{:.4}", amt.currency, amt.value);
                if seen.insert(format!("{}@{}", amt.raw, sig)) {
                    results.push(amt);
                }
                i += 1;
                continue;
            }

            // Case 2: Two-token pair: "<CURRENCY> <NUMBER>" or "<NUMBER> <CURRENCY>"
            if i + 1 < tokens.len() {
                let next_tok = trim_outer_punct(tokens[i + 1]);
                if let Some(curr) = normalize_currency_token(tok) {
                    if let Some(val) = parse_monetary_number(next_tok) {
                        let raw = format!("{} {}", tok, next_tok);
                        if seen.insert(raw.clone()) {
                            results.push(ExtractedAmount {
                                raw,
                                value: val,
                                currency: curr.to_string(),
                            });
                        }
                        i += 2;
                        continue;
                    }
                } else if let Some(val) = parse_monetary_number(tok) {
                    if let Some(curr) = normalize_currency_token(next_tok) {
                        let raw = format!("{} {}", tok, next_tok);
                        if seen.insert(raw.clone()) {
                            results.push(ExtractedAmount {
                                raw,
                                value: val,
                                currency: curr.to_string(),
                            });
                        }
                        i += 2;
                        continue;
                    }
                }
            }

            i += 1;
        }
    }

    results
}

fn trim_outer_punct(s: &str) -> &str {
    s.trim_matches(|c: char| matches!(c, '(' | ')' | '[' | ']' | '{' | '}' | '"' | '\'' | ','))
        .trim_end_matches(['.', ':', ';'])
}

fn normalize_currency_token(tok: &str) -> Option<&'static str> {
    match tok {
        "€" => Some("EUR"),
        "$" | "US$" => Some("USD"),
        "£" => Some("GBP"),
        _ => match tok.to_ascii_uppercase().as_str() {
            "EUR" | "EUROS" | "EURO" => Some("EUR"),
            "USD" => Some("USD"),
            "GBP" => Some("GBP"),
            "CHF" => Some("CHF"),
            "CAD" => Some("CAD"),
            _ => None,
        },
    }
}

fn parse_combined_amount_token(tok: &str) -> Option<ExtractedAmount> {
    if tok.is_empty() {
        return None;
    }
    let prefixes = [("€", "EUR"), ("US$", "USD"), ("$", "USD"), ("£", "GBP")];
    for (sym, code) in prefixes {
        if let Some(rest) = tok.strip_prefix(sym) {
            if let Some(val) = parse_monetary_number(rest.trim()) {
                return Some(ExtractedAmount {
                    raw: tok.to_string(),
                    value: val,
                    currency: code.to_string(),
                });
            }
        }
    }
    let suffixes = [
        ("€", "EUR"),
        ("$", "USD"),
        ("£", "GBP"),
        ("EUR", "EUR"),
        ("USD", "USD"),
        ("GBP", "GBP"),
    ];
    for (sym, code) in suffixes {
        if let Some(rest) = tok.strip_suffix(sym) {
            if let Some(val) = parse_monetary_number(rest.trim()) {
                return Some(ExtractedAmount {
                    raw: tok.to_string(),
                    value: val,
                    currency: code.to_string(),
                });
            }
        }
    }
    None
}

fn parse_monetary_number(s: &str) -> Option<f64> {
    let s = s.trim();
    if s.is_empty() {
        return None;
    }
    let (sign, digits_part) = if let Some(rest) = s.strip_prefix('-') {
        (-1.0f64, rest)
    } else if let Some(rest) = s.strip_prefix('+') {
        (1.0f64, rest)
    } else {
        (1.0f64, s)
    };

    if digits_part.is_empty()
        || !digits_part.chars().any(|c| c.is_ascii_digit())
        || !digits_part
            .chars()
            .all(|c| c.is_ascii_digit() || c == '.' || c == ',')
    {
        return None;
    }

    let last_dot = digits_part.rfind('.');
    let last_comma = digits_part.rfind(',');

    let normalized = match (last_dot, last_comma) {
        (Some(d), Some(c)) => {
            if d > c {
                // Anglo format: 1,250.50
                digits_part.replace(',', "")
            } else {
                // European format: 1.250,50
                digits_part.replace('.', "").replace(',', ".")
            }
        }
        (None, Some(c)) => {
            let after = digits_part.len() - c - 1;
            if after == 3 && digits_part.matches(',').count() >= 1 && c > 0 {
                // 1,250 -> thousands
                digits_part.replace(',', "")
            } else {
                // 250,50 -> decimal
                digits_part.replace(',', ".")
            }
        }
        (Some(_), None) => {
            if digits_part.matches('.').count() > 1 {
                digits_part.replace('.', "")
            } else {
                digits_part.to_string()
            }
        }
        (None, None) => digits_part.to_string(),
    };

    let parsed = normalized.parse::<f64>().ok()?;
    if parsed.is_finite() {
        Some(((sign * parsed) * 100.0).round() / 100.0)
    } else {
        None
    }
}

fn extract_dates(text: &str) -> Vec<String> {
    let mut dates = Vec::new();
    let mut seen = HashSet::new();

    for raw_tok in text.split(|c: char| {
        c.is_whitespace() || matches!(c, '|' | ',' | ';' | '(' | ')' | '[' | ']' | '"' | '\'')
    }) {
        // Handle `Date:2026-12-12` without breaking URLs
        let candidate = if !raw_tok.contains("://") {
            raw_tok.rsplit(':').next().unwrap_or(raw_tok)
        } else {
            raw_tok
        };
        let tok = candidate.trim_end_matches('.');
        if tok.len() == 10 && is_valid_date_token(tok) && seen.insert(tok.to_string()) {
            dates.push(tok.to_string());
        }
    }

    dates
}

fn is_valid_date_token(tok: &str) -> bool {
    let bytes = tok.as_bytes();
    if bytes.len() != 10 {
        return false;
    }

    // YYYY-MM-DD or YYYY/MM/DD
    if (bytes[4] == b'-' || bytes[4] == b'/') && bytes[7] == bytes[4] {
        if let (Ok(y), Ok(m), Ok(d)) = (
            tok[0..4].parse::<u32>(),
            tok[5..7].parse::<u32>(),
            tok[8..10].parse::<u32>(),
        ) {
            return (1900..=2100).contains(&y) && (1..=12).contains(&m) && (1..=31).contains(&d);
        }
    }

    // DD/MM/YYYY, DD.MM.YYYY, DD-MM-YYYY
    if matches!(bytes[2], b'/' | b'.' | b'-') && bytes[5] == bytes[2] {
        if let (Ok(d), Ok(m), Ok(y)) = (
            tok[0..2].parse::<u32>(),
            tok[3..5].parse::<u32>(),
            tok[6..10].parse::<u32>(),
        ) {
            return (1..=31).contains(&d) && (1..=12).contains(&m) && (1900..=2100).contains(&y);
        }
    }

    false
}

fn extract_emails(text: &str) -> Vec<String> {
    let mut emails = Vec::new();
    let mut seen = HashSet::new();

    for raw_tok in text.split(|c: char| {
        c.is_whitespace() || matches!(c, '|' | '<' | '>' | '(' | ')' | '[' | ']' | ',' | ';' | '"' | '\'')
    }) {
        let tok = raw_tok
            .trim_start_matches("mailto:")
            .trim_matches(|c: char| matches!(c, ':' | '.'));
        if tok.contains("://") {
            continue;
        }
        if let Some((local, domain)) = tok.split_once('@') {
            if !local.is_empty()
                && !domain.contains('@')
                && local
                    .chars()
                    .all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '%' | '+' | '-'))
                && is_valid_email_domain(domain)
                && seen.insert(tok.to_string())
            {
                emails.push(tok.to_string());
            }
        }
    }

    emails
}

fn is_valid_email_domain(domain: &str) -> bool {
    let parts: Vec<&str> = domain.split('.').collect();
    if parts.len() < 2 {
        return false;
    }
    let tld = *parts.last().unwrap();
    tld.len() >= 2
        && tld.chars().all(|c| c.is_ascii_alphabetic())
        && parts.iter().all(|p| {
            !p.is_empty()
                && p.chars()
                    .all(|c| c.is_ascii_alphanumeric() || c == '-')
        })
}

fn extract_urls(text: &str) -> Vec<String> {
    let mut urls = Vec::new();
    let mut seen = HashSet::new();

    for raw_tok in text.split(|c: char| {
        c.is_whitespace() || matches!(c, '|' | '<' | '>' | '(' | ')' | '[' | ']' | '"' | '\'')
    }) {
        if raw_tok.starts_with("https://") || raw_tok.starts_with("http://") {
            let cleaned = raw_tok.trim_end_matches(['.', ',', ';', ')', ']']);
            let after_scheme = cleaned.split_once("://").map(|(_, rest)| rest).unwrap_or("");
            if after_scheme.len() >= 3 && after_scheme.contains('.') && seen.insert(cleaned.to_string()) {
                urls.push(cleaned.to_string());
            }
        }
    }

    urls
}

fn build_document_summary(
    raw_lines: &[&str],
    tables: &[ExtractedTable],
    amounts: &[ExtractedAmount],
    dates: &[String],
    key_values: &[KeyValuePair],
) -> String {
    let headline = raw_lines
        .iter()
        .map(|l| l.trim().trim_start_matches('#').trim())
        .find(|l| !l.is_empty() && !l.contains('|'))
        .unwrap_or("Structured document");

    let mut parts = vec![headline.to_string()];

    if !tables.is_empty() {
        let total_rows: usize = tables.iter().map(|t| t.rows.len()).sum();
        parts.push(format!(
            "{} table(s) ({} data rows)",
            tables.len(),
            total_rows
        ));
    }

    if let Some(max_amt) = amounts.iter().max_by(|a, b| {
        a.value
            .partial_cmp(&b.value)
            .unwrap_or(std::cmp::Ordering::Equal)
    }) {
        parts.push(format!(
            "{} monetary amount(s) (peak {:.2} {})",
            amounts.len(),
            max_amt.value,
            max_amt.currency
        ));
    }

    if let Some(first_date) = dates.first() {
        parts.push(format!("dated {}", first_date));
    }

    if !key_values.is_empty() {
        parts.push(format!("{} metadata field(s)", key_values.len()));
    }

    parts.join(" — ")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_extract_structured_document_on_real_sample_invoice_pdf() {
        let pdf_bytes =
            include_bytes!("../../../apps/web/public/samples/sample_invoice.pdf");
        let extracted_text = extract_text_from_pdf_bytes(pdf_bytes);
        assert!(extracted_text.contains("ALKYVO CLOUD & HYBRID STUDIO - TAX INVOICE"));
        assert!(extracted_text.contains("WebGPU_Studio_Enterprise"));

        let doc = extract_structured_document(&extracted_text);
        assert_eq!(doc.tables.len(), 1);
        assert_eq!(
            doc.tables[0].headers,
            vec!["Item", "Quantity", "Unit_Price", "Line_Total"]
        );
        assert_eq!(doc.tables[0].rows.len(), 3);
        assert!(doc.csv.contains("WebGPU_Studio_Enterprise,5,250.00 EUR,1250.00 EUR"));
        assert_eq!(doc.dates, vec!["2026-12-12"]);
        assert_eq!(doc.emails, vec!["billing@alkyvo.io"]);
        assert_eq!(doc.urls, vec!["https://alkyvo.io"]);
        assert!(doc
            .amounts
            .iter()
            .any(|a| (a.value - 2076.60).abs() < 0.01 && a.currency == "EUR"));
        assert!(doc
            .key_values
            .iter()
            .any(|kv| kv.key == "Invoice" && kv.value == "INV-2026-089"));
        assert!(doc
            .key_values
            .iter()
            .any(|kv| kv.key == "Website" && kv.value == "https://alkyvo.io"));
        assert_eq!(doc.stats.table_count, 1);
    }

    #[test]
    fn test_flate_decode_compressed_pdf_stream_and_tj_kerning() {
        // Compress a real PDF BT..ET stream with miniz_oxide deflate_to_vec_zlib
        let content = b"BT /F1 12 Tf 40 700 Td [(Quarterly) -250 (Report) -220 (14/03/2026)] TJ T* (Budget: $1,450.75) Tj ET";
        let compressed = miniz_oxide::deflate::compress_to_vec_zlib(content, 6);

        let mut pdf = Vec::new();
        pdf.extend_from_slice(b"%PDF-1.4\n1 0 obj\n<< /Filter /FlateDecode /Length ");
        pdf.extend_from_slice(compressed.len().to_string().as_bytes());
        pdf.extend_from_slice(b" >>\nstream\n");
        pdf.extend_from_slice(&compressed);
        pdf.extend_from_slice(b"\nendstream\nendobj\n%%EOF");

        let text = extract_text_from_pdf_bytes(&pdf);
        assert!(text.contains("Quarterly Report 14/03/2026"));
        assert!(text.contains("Budget: $1,450.75"));

        let parsed = extract_structured_document(&text);
        assert_eq!(parsed.dates, vec!["14/03/2026"]);
        assert_eq!(parsed.amounts.len(), 1);
        assert_eq!(parsed.amounts[0].currency, "USD");
        assert!((parsed.amounts[0].value - 1450.75).abs() < 0.01);
    }

    #[test]
    fn test_semicolon_and_tab_tables_csv_escaping_and_euro_formats() {
        let raw = "Product;Description;Net Amount\n\"Alkyvo, Pro\";Hybrid WebGPU Engine;1.250,50 €\nCloud Addon;Rust Worker Cluster;£320.00\n\nContact: ops@alkyvo.io\nIssued: 25.11.2026";
        let res = extract_structured_document(raw);
        assert_eq!(res.tables.len(), 1);
        assert_eq!(res.tables[0].rows.len(), 2);
        // Check RFC-4180 CSV escaping for commas & quotes
        assert!(res.csv.contains("\"\"\"Alkyvo, Pro\"\"\""));
        assert!(res
            .amounts
            .iter()
            .any(|a| a.currency == "EUR" && (a.value - 1250.50).abs() < 0.01));
        assert!(res
            .amounts
            .iter()
            .any(|a| a.currency == "GBP" && (a.value - 320.00).abs() < 0.01));
        assert_eq!(res.dates, vec!["25.11.2026"]);
        assert_eq!(res.emails, vec!["ops@alkyvo.io"]);
    }
}
