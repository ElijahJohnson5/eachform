//! The stored record envelope, the TS SDK's (`packages/server-sdk/src/storage/record.ts`):
//! `{"id", "createdAt", "updatedAt", "updatedBy", "schemaVersion", "body", "attempt"?}` as UTF-8
//! JSON, its version the adapter's.

use serde_json::{Map, Value, json};

use super::keys::is_actor_id;

/// One feature record as read from storage.
#[derive(Debug, Clone, PartialEq)]
pub(crate) struct FeatureRecord {
    pub(crate) id: String,
    pub(crate) version: u64,
    pub(crate) created_at: String,
    pub(crate) updated_at: String,
    pub(crate) updated_by: String,
    pub(crate) schema_version: u64,
    pub(crate) body: Map<String, Value>,
    /// The write attempt's tag (64 lower-case hex), when the write named one.
    pub(crate) attempt: Option<String>,
}

impl FeatureRecord {
    /// The protocol `feature-record` a panel's data holds.
    pub(crate) fn protocol(&self) -> Value {
        json!({
            "id": self.id,
            "version": self.version,
            "createdAt": self.created_at,
            "updatedAt": self.updated_at,
            "updatedBy": self.updated_by,
            "body": self.body,
        })
    }
}

pub(crate) fn is_attempt(value: &str) -> bool {
    value.len() == 64
        && value
            .bytes()
            .all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
}

/// `YYYY-MM-DDTHH:MM:SS.mmmZ` with a valid month, day and time.
fn is_timestamp(text: &str) -> bool {
    let bytes = text.as_bytes();
    if bytes.len() != 24 {
        return false;
    }
    let digits = |range: std::ops::Range<usize>| -> Option<u32> {
        let part = text.get(range)?;
        if part.bytes().all(|b| b.is_ascii_digit()) {
            part.parse().ok()
        } else {
            None
        }
    };
    let punctuation = [
        (4, b'-'),
        (7, b'-'),
        (10, b'T'),
        (13, b':'),
        (16, b':'),
        (19, b'.'),
        (23, b'Z'),
    ];
    if punctuation.iter().any(|(at, c)| bytes.get(*at) != Some(c)) {
        return false;
    }
    matches!(
        (
            digits(0..4),
            digits(5..7),
            digits(8..10),
            digits(11..13),
            digits(14..16),
            digits(17..19),
            digits(20..23)
        ),
        (
            Some(_),
            Some(1..=12),
            Some(1..=31),
            Some(0..=23),
            Some(0..=59),
            Some(0..=59),
            Some(_)
        )
    )
}

/// The record's bytes (members in the TS SDK's order).
pub(crate) fn encode_record(record: &FeatureRecord) -> Vec<u8> {
    serde_json::to_vec(&Envelope {
        id: &record.id,
        created_at: &record.created_at,
        updated_at: &record.updated_at,
        updated_by: &record.updated_by,
        schema_version: record.schema_version,
        body: &record.body,
        attempt: record.attempt.as_deref(),
    })
    .unwrap_or_default()
}

/// The envelope's members in the TS SDK's order (a struct, so the order does not depend on
/// serde_json's `preserve_order`). The body's own member order is serde_json's: JSON object
/// order is not meaningful, and each SDK decodes the other's bytes.
#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct Envelope<'a> {
    id: &'a str,
    created_at: &'a str,
    updated_at: &'a str,
    updated_by: &'a str,
    schema_version: u64,
    body: &'a Map<String, Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    attempt: Option<&'a str>,
}

/// The record under `id` at `version`, or `None` when the bytes are not a valid envelope.
pub(crate) fn decode_record(bytes: &[u8], version: u64, id: &str) -> Option<FeatureRecord> {
    let text = std::str::from_utf8(bytes).ok()?;
    let Value::Object(mut parsed) = serde_json::from_str::<Value>(text).ok()? else {
        return None;
    };
    let string = |value: Option<Value>| match value {
        Some(Value::String(text)) => Some(text),
        _ => None,
    };
    if parsed.get("id").and_then(Value::as_str) != Some(id) || version < 1 {
        return None;
    }
    let created_at = string(parsed.remove("createdAt")).filter(|t| is_timestamp(t))?;
    let updated_at = string(parsed.remove("updatedAt")).filter(|t| is_timestamp(t))?;
    if updated_at < created_at {
        return None;
    }
    let updated_by = string(parsed.remove("updatedBy")).filter(|t| is_actor_id(t))?;
    let schema_version = parsed
        .remove("schemaVersion")
        .and_then(|v| v.as_u64())
        .filter(|v| (1..=9_007_199_254_740_991).contains(v))?;
    let Some(Value::Object(body)) = parsed.remove("body") else {
        return None;
    };
    let attempt = match parsed.remove("attempt") {
        None => None,
        Some(Value::String(tag)) if is_attempt(&tag) => Some(tag),
        Some(_) => return None,
    };
    Some(FeatureRecord {
        id: id.to_owned(),
        version,
        created_at,
        updated_at,
        updated_by,
        schema_version,
        body,
        attempt,
    })
}

/// `YYYY-MM-DDTHH:MM:SS.mmmZ` for a Unix time in milliseconds (JS `toISOString`).
pub(crate) fn iso_instant(unix_ms: u64) -> String {
    let seconds = i64::try_from(unix_ms / 1000).unwrap_or(0);
    let text = eachform_protocol::utc::format_utc_seconds(seconds)
        .unwrap_or_else(|| "1970-01-01T00:00:00Z".to_owned());
    let stem = text.trim_end_matches('Z');
    format!("{stem}.{:03}Z", unix_ms % 1000)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn record() -> FeatureRecord {
        let mut body = Map::new();
        body.insert("done".to_owned(), Value::Bool(true));
        FeatureRecord {
            id: "r1".to_owned(),
            version: 3,
            created_at: "2025-01-02T03:04:05.000Z".to_owned(),
            updated_at: "2025-01-02T03:04:06.000Z".to_owned(),
            updated_by: "user_1".to_owned(),
            schema_version: 1,
            body,
            attempt: Some("a".repeat(64)),
        }
    }

    #[test]
    fn round_trips_and_refuses_bad_envelopes() {
        let bytes = encode_record(&record());
        assert_eq!(decode_record(&bytes, 3, "r1"), Some(record()));
        assert_eq!(decode_record(&bytes, 3, "r2"), None);
        let mut bad = record();
        bad.updated_at = "2024-01-01T00:00:00.000Z".to_owned();
        assert_eq!(decode_record(&encode_record(&bad), 1, "r1"), None);
        let mut tag = record();
        tag.attempt = Some("nothex".to_owned());
        assert_eq!(decode_record(&encode_record(&tag), 1, "r1"), None);
        assert_eq!(decode_record(b"{}", 1, "r1"), None);
    }

    #[test]
    fn envelope_bytes_are_the_ts_sdks() {
        // `encodeRecord` in packages/server-sdk/src/storage/record.ts (JSON.stringify order).
        let expected = format!(
            "{{\"id\":\"r1\",\"createdAt\":\"2025-01-02T03:04:05.000Z\",\"updatedAt\":\"2025-01-02T03:04:06.000Z\",\"updatedBy\":\"user_1\",\"schemaVersion\":1,\"body\":{{\"done\":true}},\"attempt\":\"{}\"}}",
            "a".repeat(64)
        );
        assert_eq!(String::from_utf8(encode_record(&record())), Ok(expected));
    }

    #[test]
    fn instants() {
        assert_eq!(iso_instant(1_796_443_200_123), "2026-12-05T04:00:00.123Z");
        assert!(is_timestamp(&iso_instant(0)));
    }
}
