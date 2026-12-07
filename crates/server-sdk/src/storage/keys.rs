//! Storage keys, byte for byte the TS SDK's (`packages/server-sdk/src/storage/keys.ts`):
//!
//! - record: `eachform/v1/<app>/<env>/<tenant>/<feature>/<collection>/r/<id>`
//! - index entry: `…/<collection>/i/<field>/<value>/<id>`, the value `s.<escaped>` (or
//!   `h.<sha256 hex>` when longer than 128), `n.<number>`, `b.true` or `b.false`
//! - record count: `…/<collection>/m`
//! - schema registry: `eachform/v1/<app>/<env>/<tenant>/_sys/schema/<feature>/<collection>`
//!
//! Every segment is escaped: `[A-Za-z0-9_.-]` stays, every other UTF-8 byte is `%XX` (upper
//! case), and a segment of `.` or `..` escapes its dots.

use serde_json::Value;
use sha2::{Digest, Sha256};

const KEY_ROOT: &str = "eachform/v1";
const MAX_KEY_BYTES: usize = 1024;
const MAX_SEGMENT_LENGTH: usize = 384;
const MAX_INLINE_INDEX_VALUE: usize = 128;

/// A key segment that fails its pattern (never carries the value).
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct KeyError(pub(crate) &'static str);

fn is_opaque_id(value: &str) -> bool {
    let mut bytes = value.bytes();
    matches!(bytes.next(), Some(b) if b.is_ascii_alphanumeric())
        && value.len() <= 128
        && bytes.all(|b| b.is_ascii_alphanumeric() || b"._:@|/+=-".contains(&b))
}

pub(crate) fn is_tenant_id(value: &str) -> bool {
    is_opaque_id(value)
}

pub(crate) fn is_actor_id(value: &str) -> bool {
    is_opaque_id(value)
}

fn is_environment(value: &str) -> bool {
    let mut bytes = value.bytes();
    matches!(bytes.next(), Some(b'a'..=b'z'))
        && value.len() <= 32
        && bytes.all(|b| matches!(b, b'a'..=b'z' | b'0'..=b'9' | b'-'))
}

/// `^[a-z][a-z0-9]*(-[a-z0-9]+)*$`, at most 64.
pub(crate) fn is_feature_id(value: &str) -> bool {
    value.len() <= 64
        && value.split('-').enumerate().all(|(index, part)| {
            let mut bytes = part.bytes();
            let first = bytes.next();
            let first_ok = if index == 0 {
                matches!(first, Some(b'a'..=b'z'))
            } else {
                matches!(first, Some(b'a'..=b'z' | b'0'..=b'9'))
            };
            first_ok && bytes.all(|b| matches!(b, b'a'..=b'z' | b'0'..=b'9'))
        })
}

/// `^[a-z][a-zA-Z0-9]{0,31}$`: collection and field names.
pub(crate) fn is_field_name(value: &str) -> bool {
    let mut bytes = value.bytes();
    matches!(bytes.next(), Some(b'a'..=b'z'))
        && value.len() <= 32
        && bytes.all(|b| b.is_ascii_alphanumeric())
}

/// `^[A-Za-z0-9_-]{1,64}$`.
pub(crate) fn is_record_id(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= 64
        && value
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
}

fn percent_encode(value: &str) -> String {
    let mut out = String::with_capacity(value.len());
    for byte in value.bytes() {
        if byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b'.' | b'-') {
            out.push(char::from(byte));
        } else {
            out.push_str(&format!("%{byte:02X}"));
        }
    }
    if out == "." || out == ".." {
        return out.replace('.', "%2E");
    }
    out
}

fn escape_segment(value: &str) -> Result<String, KeyError> {
    if value.is_empty() {
        return Err(KeyError("segment"));
    }
    let out = percent_encode(value);
    if out.len() > MAX_SEGMENT_LENGTH {
        return Err(KeyError("segment"));
    }
    Ok(out)
}

fn segment(kind: &'static str, value: &str, valid: fn(&str) -> bool) -> Result<String, KeyError> {
    if !valid(value) {
        return Err(KeyError(kind));
    }
    escape_segment(value)
}

/// A JS `String(number)` for the integers an index holds (`-0` is `0`).
fn number_text(value: &serde_json::Number) -> Option<String> {
    if let Some(i) = value.as_i64() {
        return Some(i.to_string());
    }
    if let Some(u) = value.as_u64() {
        return Some(u.to_string());
    }
    let f = value.as_f64()?;
    if !f.is_finite() {
        return None;
    }
    if f == 0.0 {
        return Some("0".to_owned());
    }
    if f.fract() == 0.0 && f.abs() < 1e21 {
        return Some(format!("{f:.0}"));
    }
    Some(format!("{f}"))
}

/// The index segment of a value: `s.`, `h.`, `n.` or `b.`.
pub(crate) fn encode_index_value(value: &Value) -> Result<String, KeyError> {
    match value {
        Value::String(text) => {
            if text.encode_utf16().count() <= MAX_INLINE_INDEX_VALUE {
                let escaped = percent_encode(text);
                if escaped.len() <= MAX_INLINE_INDEX_VALUE {
                    return Ok(format!("s.{escaped}"));
                }
            }
            let digest = Sha256::digest(text.as_bytes());
            Ok(format!("h.{}", hex(&digest)))
        }
        Value::Number(number) => {
            let text = number_text(number).ok_or(KeyError("indexValue"))?;
            Ok(format!("n.{}", escape_segment(&text)?))
        }
        Value::Bool(flag) => Ok(if *flag { "b.true" } else { "b.false" }.to_owned()),
        _ => Err(KeyError("indexValue")),
    }
}

pub(crate) fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

fn join(parts: &[&str]) -> Result<String, KeyError> {
    let key = parts.join("/");
    if key.len() > MAX_KEY_BYTES {
        return Err(KeyError("segment"));
    }
    Ok(key)
}

/// The keys of one collection for one tenant.
#[derive(Debug, Clone)]
pub(crate) struct CollectionKeys {
    base: String,
    /// The prefix of every record key (`…/r/`).
    pub(crate) records: String,
    /// The record count (`…/m`).
    pub(crate) meta: String,
}

/// The tenant's key prefix, without the trailing slash.
fn tenant_base(app_id: &str, environment: &str, tenant_id: &str) -> Result<String, KeyError> {
    join(&[
        KEY_ROOT,
        &segment("appId", app_id, is_opaque_id)?,
        &segment("environment", environment, is_environment)?,
        &segment("tenantId", tenant_id, is_tenant_id)?,
    ])
}

impl CollectionKeys {
    pub(crate) fn new(
        app_id: &str,
        environment: &str,
        tenant_id: &str,
        feature: &str,
        collection: &str,
    ) -> Result<Self, KeyError> {
        let base = join(&[
            &tenant_base(app_id, environment, tenant_id)?,
            &segment("feature", feature, is_feature_id)?,
            &segment("collection", collection, is_field_name)?,
        ])?;
        Ok(Self {
            records: format!("{base}/r/"),
            meta: format!("{base}/m"),
            base,
        })
    }

    pub(crate) fn record(&self, id: &str) -> Result<String, KeyError> {
        join(&[&self.base, "r", &segment("recordId", id, is_record_id)?])
    }

    pub(crate) fn index_prefix(&self, field: &str, value: &Value) -> Result<String, KeyError> {
        let key = join(&[
            &self.base,
            "i",
            &segment("field", field, is_field_name)?,
            &encode_index_value(value)?,
        ])?;
        Ok(format!("{key}/"))
    }

    pub(crate) fn index_entry(
        &self,
        field: &str,
        value: &Value,
        id: &str,
    ) -> Result<String, KeyError> {
        join(&[
            &self.base,
            "i",
            &segment("field", field, is_field_name)?,
            &encode_index_value(value)?,
            &segment("recordId", id, is_record_id)?,
        ])
    }
}

/// The schema registry entry of a collection for a tenant.
pub(crate) fn schema_registry_key(
    app_id: &str,
    environment: &str,
    tenant_id: &str,
    feature: &str,
    collection: &str,
) -> Result<String, KeyError> {
    join(&[
        &tenant_base(app_id, environment, tenant_id)?,
        "_sys",
        "schema",
        &segment("feature", feature, is_feature_id)?,
        &segment("collection", collection, is_field_name)?,
    ])
}

/// `^[a-z][a-z0-9-]{0,31}$`: a system key namespace.
fn is_namespace(value: &str) -> bool {
    let mut bytes = value.bytes();
    value.len() <= 32
        && bytes.next().is_some_and(|b| b.is_ascii_lowercase())
        && bytes.all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
}

/// The prefix of a tenant's system keys in `namespace` (`<tenant>/_sys/<namespace>/`).
pub(crate) fn system_prefix(
    app_id: &str,
    environment: &str,
    tenant_id: &str,
    namespace: &str,
) -> Result<String, KeyError> {
    let key = join(&[
        &tenant_base(app_id, environment, tenant_id)?,
        "_sys",
        &segment("namespace", namespace, is_namespace)?,
    ])?;
    Ok(format!("{key}/"))
}

/// A tenant-scoped key for SDK internals outside feature collections (action results, sequence
/// journals): `<tenant>/_sys/<namespace>/<parts…>`, 1 to 8 parts, each escaped like any segment.
pub(crate) fn system_key(
    app_id: &str,
    environment: &str,
    tenant_id: &str,
    namespace: &str,
    parts: &[&str],
) -> Result<String, KeyError> {
    if parts.is_empty() || parts.len() > 8 {
        return Err(KeyError("segment"));
    }
    let mut segments = vec![
        tenant_base(app_id, environment, tenant_id)?,
        "_sys".to_owned(),
        segment("namespace", namespace, is_namespace)?,
    ];
    for part in parts {
        segments.push(escape_segment(part)?);
    }
    let refs: Vec<&str> = segments.iter().map(String::as_str).collect();
    join(&refs)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn escapes_like_the_ts_sdk() {
        assert_eq!(
            percent_encode("job:1/\u{e4} \u{fc}.~"),
            "job%3A1%2F%C3%A4%20%C3%BC.%7E"
        );
        assert_eq!(percent_encode(".."), "%2E%2E");
        assert_eq!(encode_index_value(&json!(true)), Ok("b.true".to_owned()));
        assert_eq!(encode_index_value(&json!(-3)), Ok("n.-3".to_owned()));
        assert_eq!(encode_index_value(&json!(2.0)), Ok("n.2".to_owned()));
        let long = encode_index_value(&json!("\u{e4}".repeat(22))).unwrap_or_default();
        assert_eq!(
            long,
            "h.f05bdba1028aa0091817dd44613ad1c88b07e557f38a790346e506c2517dd0da"
        );
        assert!(encode_index_value(&json!(null)).is_err());
    }

    #[test]
    fn system_keys_escape_their_parts() {
        assert_eq!(
            system_key("app", "prod", "t-1", "actions", &["jobs.addNote", "ab"]).ok(),
            Some("eachform/v1/app/prod/t-1/_sys/actions/jobs.addNote/ab".to_owned())
        );
        assert_eq!(
            system_prefix("app", "prod", "t-1", "action-count").ok(),
            Some("eachform/v1/app/prod/t-1/_sys/action-count/".to_owned())
        );
        assert!(system_key("app", "prod", "t", "Bad", &["x"]).is_err());
        assert!(system_key("app", "prod", "t", "ok", &[]).is_err());
        assert_eq!(
            system_key("app", "prod", "t", "ok", &["a/b"]).ok(),
            Some("eachform/v1/app/prod/t/_sys/ok/a%2Fb".to_owned())
        );
    }

    #[test]
    fn collection_and_registry_keys() {
        let keys = CollectionKeys::new(
            "fieldservice",
            "production",
            "tenant-a",
            "job-notes",
            "notes",
        );
        let Ok(keys) = keys else {
            panic!("keys");
        };
        assert_eq!(
            keys.record("n1").ok().as_deref(),
            Some("eachform/v1/fieldservice/production/tenant-a/job-notes/notes/r/n1")
        );
        assert_eq!(
            keys.meta,
            "eachform/v1/fieldservice/production/tenant-a/job-notes/notes/m"
        );
        assert!(keys.record("a/b").is_err());
        assert_eq!(
            schema_registry_key("fieldservice", "production", "t:1", "job-notes", "notes")
                .ok()
                .as_deref(),
            Some("eachform/v1/fieldservice/production/t%3A1/_sys/schema/job-notes/notes")
        );
        assert!(is_feature_id("job-notes") && !is_feature_id("Job") && !is_feature_id("a--b"));
    }
}
