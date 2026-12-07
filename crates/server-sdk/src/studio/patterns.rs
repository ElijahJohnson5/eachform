//! The value checks of the Studio relay, each the TS relay's regular expression or JavaScript
//! test exactly: ids, slugs, digests, codes, bearer tokens, and lengths in UTF-16 code units
//! (JavaScript's `String#length`) where the TS relay bounds text.

use serde_json::{Map, Value};

/// `Number.MAX_SAFE_INTEGER`.
pub(crate) const MAX_SAFE: u64 = 9_007_199_254_740_991;

/// `^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$`
pub(crate) fn is_uuid(value: &str) -> bool {
    let bytes = value.as_bytes();
    bytes.len() == 36
        && bytes.iter().enumerate().all(|(index, byte)| {
            if matches!(index, 8 | 13 | 18 | 23) {
                *byte == b'-'
            } else {
                matches!(byte, b'0'..=b'9' | b'a'..=b'f')
            }
        })
}

/// `^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$`
pub(crate) fn is_slug(value: &str) -> bool {
    let mut bytes = value.bytes();
    if !bytes.next().is_some_and(|b| b.is_ascii_lowercase()) {
        return false;
    }
    !value.ends_with('-')
        && !value.contains("--")
        && value
            .bytes()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
}

/// `^[a-z0-9]+(-[a-z0-9]+)*$` (a draft page slug).
pub(crate) fn is_page_slug(value: &str) -> bool {
    !value.is_empty()
        && !value.starts_with('-')
        && !value.ends_with('-')
        && !value.contains("--")
        && value
            .bytes()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
}

/// `^[a-z][a-z0-9]*(?:[._-][a-z0-9]+)*$` (a slot name a turn may draft in).
pub(crate) fn is_place(value: &str) -> bool {
    let bytes = value.as_bytes();
    if !bytes.first().is_some_and(u8::is_ascii_lowercase) {
        return false;
    }
    let mut after_separator = false;
    for byte in bytes {
        match byte {
            b'a'..=b'z' | b'0'..=b'9' => after_separator = false,
            b'.' | b'_' | b'-' if !after_separator => after_separator = true,
            _ => return false,
        }
    }
    !after_separator
}

/// `^[a-z][A-Za-z0-9]*(\.[a-z][A-Za-z0-9]*)*$` (the contract's `primitiveName`).
pub(crate) fn is_region(value: &str) -> bool {
    value.split('.').all(|segment| {
        let mut bytes = segment.bytes();
        bytes.next().is_some_and(|b| b.is_ascii_lowercase())
            && bytes.all(|b| b.is_ascii_alphanumeric())
    })
}

/// `^sha256:[0-9a-f]{64}$`
pub(crate) fn is_digest(value: &str) -> bool {
    value.strip_prefix("sha256:").is_some_and(|hex| {
        hex.len() == 64 && hex.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
    })
}

/// `^[a-z][a-z0-9_]{0,63}$`
pub(crate) fn is_code(value: &str) -> bool {
    let mut bytes = value.bytes();
    (1..=64).contains(&value.len())
        && bytes.next().is_some_and(|b| b.is_ascii_lowercase())
        && bytes.all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'_')
}

/// `^[A-Za-z0-9][A-Za-z0-9._~:@+=/-]{0,127}$` (a tenant or actor id Studio accepts).
pub(crate) fn is_opaque_id(value: &str) -> bool {
    let mut bytes = value.bytes();
    (1..=128).contains(&value.len())
        && bytes.next().is_some_and(|b| b.is_ascii_alphanumeric())
        && bytes.all(|b| b.is_ascii_alphanumeric() || b"._~:@+=/-".contains(&b))
}

/// `^[A-Za-z0-9._~-]{1,512}$`
pub(crate) fn is_bearer(value: &str) -> bool {
    (1..=512).contains(&value.len())
        && value
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"._~-".contains(&b))
}

/// JavaScript's `String#length`: UTF-16 code units.
pub(crate) fn js_len(value: &str) -> usize {
    value.encode_utf16().count()
}

/// JavaScript's `String#trim` is empty.
pub(crate) fn is_blank(value: &str) -> bool {
    value
        .trim_matches(|c: char| c.is_whitespace() || c == '\u{feff}')
        .is_empty()
}

/// `Number.isSafeInteger(value) && value >= 0`, as a count.
pub(crate) fn count(value: &Value) -> Option<u64> {
    if let Some(n) = value.as_u64() {
        return (n <= MAX_SAFE).then_some(n);
    }
    let f = value.as_f64()?;
    (f >= 0.0 && f.fract() == 0.0 && f <= MAX_SAFE as f64).then_some(f as u64)
}

/// A safe integer of either sign (`Number.isSafeInteger`).
pub(crate) fn safe_integer(value: &Value) -> bool {
    if let Some(n) = value.as_i64() {
        return n.unsigned_abs() <= MAX_SAFE;
    }
    count(value).is_some()
        || value
            .as_f64()
            .is_some_and(|f| f.fract() == 0.0 && f.abs() <= MAX_SAFE as f64)
}

/// The member names, sorted and joined with `,` (the TS relay's exact-shape test).
pub(crate) fn keys(object: &Map<String, Value>) -> String {
    let mut names: Vec<&str> = object.keys().map(String::as_str).collect();
    names.sort_unstable();
    names.join(",")
}

/// A string member, if it is one.
pub(crate) fn text<'a>(object: &'a Map<String, Value>, name: &str) -> Option<&'a str> {
    object.get(name).and_then(Value::as_str)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn patterns() {
        assert!(is_uuid("01980000-0000-7000-8000-0000000000aa"));
        assert!(!is_uuid("01980000-0000-7000-8000-0000000000AA"));
        assert!(is_slug("equipment-management"));
        assert!(!is_slug("equipment--x") && !is_slug("-x") && !is_slug("x-") && !is_slug("1x"));
        assert!(is_page_slug("1-tool") && !is_page_slug("a--b"));
        assert!(is_place("job.details.sidebar") && !is_place("job..x") && !is_place("job."));
        assert!(is_region("job.header") && is_region("jobHeader") && !is_region("job..x"));
        assert!(is_digest(&format!("sha256:{}", "a".repeat(64))));
        assert!(is_code("stale_draft") && !is_code("Stale"));
        assert!(is_opaque_id("tenant-a") && !is_opaque_id("-a") && !is_opaque_id("a b"));
        assert!(is_bearer("tok_123.abc") && !is_bearer("a b"));
        assert_eq!(js_len("é😀"), 3);
        assert!(is_blank(" \n\u{feff}") && !is_blank(" a "));
        assert_eq!(count(&json!(3)), Some(3));
        assert_eq!(count(&json!(3.0)), Some(3));
        assert_eq!(count(&json!(-1)), None);
        assert_eq!(count(&json!(3.5)), None);
        assert!(safe_integer(&json!(-4)) && !safe_integer(&json!(0.5)));
    }
}
