use crate::types::CoreError;
use serde_json::Value;
use std::collections::BTreeMap;

/// Recursively serializes a `serde_json::Value` into a deterministic canonical JSON string
/// with all object keys sorted lexicographically via `BTreeMap`.
pub fn canonicalize_json_value(value: &Value) -> String {
    let mut out = String::with_capacity(64);
    write_canonical_value(value, &mut out);
    out
}

fn write_canonical_value(value: &Value, out: &mut String) {
    match value {
        Value::Null => out.push_str("null"),
        Value::Bool(b) => out.push_str(if *b { "true" } else { "false" }),
        Value::Number(n) => {
            // Normalize integer-valued floats like -0.0 cleanly while preserving JSON numbers.
            if let Some(i) = n.as_i64() {
                out.push_str(&i.to_string());
            } else if let Some(u) = n.as_u64() {
                out.push_str(&u.to_string());
            } else if let Some(f) = n.as_f64() {
                if f == 0.0 {
                    out.push_str("0.0");
                } else {
                    out.push_str(&n.to_string());
                }
            } else {
                out.push_str(&n.to_string());
            }
        }
        Value::String(s) => {
            if let Ok(escaped) = serde_json::to_string(s) {
                out.push_str(&escaped);
            } else {
                out.push('"');
                out.push_str(s);
                out.push('"');
            }
        }
        Value::Array(items) => {
            out.push('[');
            for (idx, item) in items.iter().enumerate() {
                if idx > 0 {
                    out.push(',');
                }
                write_canonical_value(item, out);
            }
            out.push(']');
        }
        Value::Object(map) => {
            let sorted: BTreeMap<&str, &Value> =
                map.iter().map(|(k, v)| (k.as_str(), v)).collect();
            out.push('{');
            for (idx, (k, v)) in sorted.into_iter().enumerate() {
                if idx > 0 {
                    out.push(',');
                }
                if let Ok(escaped_key) = serde_json::to_string(k) {
                    out.push_str(&escaped_key);
                } else {
                    out.push('"');
                    out.push_str(k);
                    out.push('"');
                }
                out.push(':');
                write_canonical_value(v, out);
            }
            out.push('}');
        }
    }
}

/// Parses a JSON string and returns its canonicalized, key-sorted representation.
pub fn canonicalize_json(params_json: &str) -> Result<String, CoreError> {
    let parsed: Value = serde_json::from_str(params_json)
        .map_err(|e| CoreError::InvalidJson(format!("Failed to parse params JSON: {}", e)))?;
    Ok(canonicalize_json_value(&parsed))
}

/// Computes a 64-character lowercase hexadecimal BLAKE3 digest over a byte slice.
pub fn blake3_hash_bytes(data: &[u8]) -> String {
    blake3::hash(data).to_hex().to_string()
}

/// Incremental O(1)-memory streaming BLAKE3 hasher for chunked uploads & OPFS streams.
#[derive(Clone, Default)]
pub struct StreamingHasher {
    hasher: blake3::Hasher,
}

impl StreamingHasher {
    pub fn new() -> Self {
        Self {
            hasher: blake3::Hasher::new(),
        }
    }

    pub fn update(&mut self, data: &[u8]) {
        self.hasher.update(data);
    }

    pub fn finalize(&self) -> String {
        self.hasher.finalize().to_hex().to_string()
    }
}

/// Computes a deterministic 64-char hex node cache key from an already-parsed `serde_json::Value`:
/// `BLAKE3(input_hash + "::" + node_kind + "::" + canonical_sorted_params_json)`.
pub fn compute_node_cache_key_value(
    input_hash: &str,
    node_kind: &str,
    params: &Value,
) -> String {
    let canonical = canonicalize_json_value(params);
    let mut hasher = blake3::Hasher::new();
    hasher.update(input_hash.as_bytes());
    hasher.update(b"::");
    hasher.update(node_kind.as_bytes());
    hasher.update(b"::");
    hasher.update(canonical.as_bytes());
    hasher.finalize().to_hex().to_string()
}

/// Computes a deterministic 64-char hex node cache key:
/// `BLAKE3(input_hash + "::" + node_kind + "::" + canonical_sorted_params_json)`.
pub fn compute_node_cache_key(
    input_hash: &str,
    node_kind: &str,
    params_json: &str,
) -> Result<String, CoreError> {
    let canonical = canonicalize_json(params_json)?;
    let mut hasher = blake3::Hasher::new();
    hasher.update(input_hash.as_bytes());
    hasher.update(b"::");
    hasher.update(node_kind.as_bytes());
    hasher.update(b"::");
    hasher.update(canonical.as_bytes());
    Ok(hasher.finalize().to_hex().to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_canonical_json_key_ordering_invariance() {
        let j1 = r#"{"z": 1, "a": {"d": true, "b": "hello"}, "arr": [{"y": 2, "x": 1}]}"#;
        let j2 = r#"{"arr":[{"x":1,"y":2}],"a":{"b":"hello","d":true},"z":1}"#;

        let c1 = canonicalize_json(j1).unwrap();
        let c2 = canonicalize_json(j2).unwrap();
        assert_eq!(c1, c2);
        assert_eq!(
            c1,
            r#"{"a":{"b":"hello","d":true},"arr":[{"x":1,"y":2}],"z":1}"#
        );

        let k1 = compute_node_cache_key("deadbeef", "WhisperTranscribe", j1).unwrap();
        let k2 = compute_node_cache_key("deadbeef", "WhisperTranscribe", j2).unwrap();
        assert_eq!(k1, k2);
        assert_eq!(k1.len(), 64);
        assert!(k1.chars().all(|c| c.is_ascii_hexdigit()));
    }

    #[test]
    fn test_streaming_hasher_matches_oneshot() {
        let payload: Vec<u8> = (0..10_000).map(|i| (i % 251) as u8).collect();
        let expected = blake3_hash_bytes(&payload);
        assert_eq!(expected.len(), 64);

        let mut streaming = StreamingHasher::new();
        for chunk in payload.chunks(317) {
            streaming.update(chunk);
        }
        assert_eq!(streaming.finalize(), expected);
    }

    #[test]
    fn test_cache_key_rejects_malformed_json() {
        let err = compute_node_cache_key("abc", "FileInput", "{broken_json").unwrap_err();
        assert!(matches!(err, CoreError::InvalidJson(_)));
    }
}
