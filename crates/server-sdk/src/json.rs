//! Host values as protocol JSON (the TS SDK's `toJsonData`): numbers rewritten as exact integers
//! or finite doubles by the protocol's own strict parser, so a value behaves the same whether
//! `serde_json`'s `arbitrary_precision` is on (as in workspace builds with Laravel Rust) or not.

use serde_json::Value;

/// Why a host value is not protocol JSON.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum NotJson {
    /// Nesting deeper than allowed.
    TooDeep,
    /// Anything else (a number outside the double range), with a short reason.
    Invalid(String),
}

/// Deepest nesting a host value may have (every protocol document allows at most 64).
pub(crate) const MAX_JSON_DEPTH: usize = 64;

/// The nesting depth of `value`: 1 for a scalar, one more per array or object level.
pub(crate) fn depth(value: &Value) -> usize {
    match value {
        Value::Array(items) => 1 + items.iter().map(depth).max().unwrap_or(0),
        Value::Object(members) => 1 + members.values().map(depth).max().unwrap_or(0),
        _ => 1,
    }
}

/// A copy of `value` in the protocol's number model, at most `max_depth` deep (an array or
/// object at the top counts as depth 1, as in the TS SDK).
pub(crate) fn to_json_data(value: &Value, max_depth: usize) -> Result<Value, NotJson> {
    let nesting = match value {
        Value::Array(_) | Value::Object(_) => depth(value),
        _ => 0,
    };
    if nesting > max_depth {
        return Err(NotJson::TooDeep);
    }
    let bytes = serde_json::to_vec(value).map_err(|error| NotJson::Invalid(error.to_string()))?;
    eachform_protocol::parse_strict(&bytes).map_err(|error| NotJson::Invalid(error.to_string()))
}

/// Canonical JSON (RFC 8785) of a value the SDK built; empty only if serialization failed,
/// which a protocol value never does.
pub(crate) fn canonical(value: &impl serde::Serialize) -> Result<Vec<u8>, String> {
    eachform_protocol::canonical_json(value).map_err(|error| error.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn depth_and_numbers() {
        assert_eq!(depth(&json!(1)), 1);
        assert_eq!(depth(&json!({"a": [1]})), 3);
        assert_eq!(to_json_data(&json!({"a": [1]}), 2), Err(NotJson::TooDeep));
        let copy = to_json_data(&json!({"n": 1.5, "i": 9_007_199_254_740_991_u64}), 4);
        assert_eq!(copy, Ok(json!({"n": 1.5, "i": 9_007_199_254_740_991_u64})));
    }
}
