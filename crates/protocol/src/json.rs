//! Strict I-JSON parsing (the `parse` stage).
//!
//! `serde_json` already enforces most of the protocol's JSON profile: valid UTF-8, no byte-order
//! mark, no lone surrogates (escaped or not) and no trailing data. Two things it does not do:
//!
//! - **Reject duplicate member names.** `serde_json::Value` keeps the last one. RFC 7493 (I-JSON)
//!   §2.3 forbids duplicates, and accepting them lets two consumers of the same bytes see
//!   different documents. [`parse_strict`] first runs `serde_json`'s parser with a visitor that
//!   builds nothing and fails on the first repeated name in any object, at any depth. Names are
//!   compared after unescaping (an escaped `a` collides with a literal `a`) and exactly
//!   (case-sensitive, no Unicode normalization).
//! - **Keep one number model when features change.** With `serde_json`'s `arbitrary_precision`
//!   feature (enabled for the whole workspace by Laravel Rust when `apps/management` is built
//!   alongside), numbers stay decimal strings: `1e400` parses, and values differ from
//!   ECMAScript's. [`parse_strict`] therefore rewrites every number as an IEEE 754 double (or the
//!   exact integer `serde_json` already holds), and rejects numbers that overflow a double, with
//!   or without that feature.
//!
//! The value itself is still built by `serde_json::from_slice`, so without `arbitrary_precision`
//! every accepted value is unchanged. `packages/protocol/src/strict-json.ts` implements the same
//! profile for TypeScript; `protocol/fixtures/raw/parse.json` pins both.

use std::collections::HashSet;
use std::fmt;

use serde::de::{self, Deserialize, Deserializer, MapAccess, SeqAccess, Visitor};
use serde_json::{Number, Value};

use crate::error::{ProtocolError, Stage};

/// Parses `bytes` as one strict I-JSON value.
///
/// # Errors
///
/// [`Stage::Parse`] for anything `serde_json::from_slice::<Value>` rejects, for duplicate member
/// names, and for numbers outside the double range.
pub fn parse_strict(bytes: &[u8]) -> Result<Value, ProtocolError> {
    let parse_error = |err: serde_json::Error| ProtocolError::new(Stage::Parse, err.to_string());
    let mut deserializer = serde_json::Deserializer::from_slice(bytes);
    NoDuplicates::deserialize(&mut deserializer).map_err(parse_error)?;
    deserializer.end().map_err(parse_error)?;
    let mut value: Value = serde_json::from_slice(bytes).map_err(parse_error)?;
    to_doubles(&mut value)?;
    Ok(value)
}

/// Rewrites every number in `value` as an exact `u64`/`i64` or a finite `f64`.
fn to_doubles(value: &mut Value) -> Result<(), ProtocolError> {
    match value {
        Value::Number(number) => {
            *number = to_double(number).ok_or_else(|| {
                ProtocolError::new(Stage::Parse, format!("number out of range: {number}"))
            })?;
        }
        Value::Array(items) => {
            for item in items {
                to_doubles(item)?;
            }
        }
        Value::Object(members) => {
            for member in members.values_mut() {
                to_doubles(member)?;
            }
        }
        Value::Null | Value::Bool(_) | Value::String(_) => {}
    }
    Ok(())
}

/// An integer written without fraction or exponent that fits `u64`/`i64` stays exact (as
/// `serde_json` stores it without `arbitrary_precision`); anything else becomes the nearest
/// double, which must be finite.
fn to_double(number: &Number) -> Option<Number> {
    if !number.is_f64() {
        if let Some(unsigned) = number.as_u64() {
            return Some(unsigned.into());
        }
        if let Some(signed) = number.as_i64() {
            return Some(signed.into());
        }
    }
    number.as_f64().and_then(Number::from_f64)
}

/// Deserializes any JSON value, keeping nothing, and fails on a repeated member name.
struct NoDuplicates;

impl<'de> Deserialize<'de> for NoDuplicates {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        deserializer.deserialize_any(NoDuplicatesVisitor)
    }
}

struct NoDuplicatesVisitor;

impl<'de> Visitor<'de> for NoDuplicatesVisitor {
    type Value = NoDuplicates;

    fn expecting(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("any JSON value")
    }

    fn visit_bool<E: de::Error>(self, _: bool) -> Result<NoDuplicates, E> {
        Ok(NoDuplicates)
    }

    fn visit_i64<E: de::Error>(self, _: i64) -> Result<NoDuplicates, E> {
        Ok(NoDuplicates)
    }

    fn visit_u64<E: de::Error>(self, _: u64) -> Result<NoDuplicates, E> {
        Ok(NoDuplicates)
    }

    fn visit_f64<E: de::Error>(self, _: f64) -> Result<NoDuplicates, E> {
        Ok(NoDuplicates)
    }

    fn visit_str<E: de::Error>(self, _: &str) -> Result<NoDuplicates, E> {
        Ok(NoDuplicates)
    }

    fn visit_unit<E: de::Error>(self) -> Result<NoDuplicates, E> {
        Ok(NoDuplicates)
    }

    fn visit_seq<A: SeqAccess<'de>>(self, mut seq: A) -> Result<NoDuplicates, A::Error> {
        while seq.next_element::<NoDuplicates>()?.is_some() {}
        Ok(NoDuplicates)
    }

    // With `arbitrary_precision`, serde_json hands each number over as a one-member map holding
    // its digits; that map has no duplicates, so it passes through here unchanged.
    fn visit_map<A: MapAccess<'de>>(self, mut map: A) -> Result<NoDuplicates, A::Error> {
        let mut names = HashSet::new();
        while let Some(name) = map.next_key::<String>()? {
            map.next_value::<NoDuplicates>()?;
            if !names.insert(name) {
                return Err(de::Error::custom("duplicate member name"));
            }
        }
        Ok(NoDuplicates)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn stage(bytes: &[u8]) -> Option<Stage> {
        parse_strict(bytes).err().map(|err| err.stage())
    }

    #[test]
    fn parses_like_serde_json() {
        for text in [
            // An escaped surrogate pair and an escaped ASCII letter.
            "{\"a\":[1,-2,3.5,1e-400,\"x\",null,true,{}],\"b\":{\"c\":\"\\ud83d\\ude00\"}}",
            r#" [ 18446744073709551615 , -9223372036854775808 , 1E2, 0.1 ] "#,
            "\"\\u0061\\n\"",
        ] {
            let expected: Value = serde_json::from_str(text).unwrap();
            let actual = parse_strict(text.as_bytes()).unwrap();
            assert_eq!(
                crate::canonical_json(&actual).unwrap(),
                crate::canonical_json(&expected).unwrap(),
                "{text}"
            );
        }
    }

    #[test]
    fn numbers_are_doubles_or_exact_integers() {
        let value = parse_strict(b"[1, -1, 18446744073709551615, 1e2, 0.5, 1e-400, 1e20]").unwrap();
        let numbers: Vec<(Option<u64>, Option<i64>, Option<f64>)> = value
            .as_array()
            .unwrap()
            .iter()
            .map(|n| (n.as_u64(), n.as_i64(), n.as_f64()))
            .collect();
        assert_eq!(numbers[0], (Some(1), Some(1), Some(1.0)));
        assert_eq!(numbers[1], (None, Some(-1), Some(-1.0)));
        assert_eq!(numbers[2].0, Some(u64::MAX));
        assert_eq!(numbers[3].2, Some(100.0));
        assert_eq!(numbers[4].2, Some(0.5));
        assert_eq!(numbers[5].2, Some(0.0));
        assert_eq!(numbers[6].2, Some(1e20));
    }

    #[test]
    fn rejects_duplicate_names_at_any_depth() {
        assert_eq!(stage(br#"{"a":1,"a":1}"#), Some(Stage::Parse));
        assert_eq!(
            stage(br#"{"x":[{"a":1,"b":{"c":1,"c":2}}]}"#),
            Some(Stage::Parse)
        );
        assert_eq!(stage(br#"[{},{"a":{},"a":{}}]"#), Some(Stage::Parse));
    }

    #[test]
    fn compares_names_after_unescaping() {
        assert_eq!(stage(b"{\"a\":1,\"\\u0061\":2}"), Some(Stage::Parse));
        assert_eq!(stage(br#"{"\/":1,"/":2}"#), Some(Stage::Parse));
        // Exact comparison: case variants and sibling objects are independent.
        assert_eq!(stage(br#"{"a":1,"A":2}"#), None);
        assert_eq!(stage(br#"[{"a":1},{"a":2}]"#), None);
        assert_eq!(stage(br#"{"a":{"a":1}}"#), None);
    }

    #[test]
    fn keeps_the_existing_rejections() {
        for bytes in [
            b"\xef\xbb\xbf{}".as_slice(),
            b"\"\xff\"",
            b"\"\\ud800\"",
            b"{\"\\udc00\":1}",
            b"1e400",
            b"[-1e400]",
            b"{} x",
            b"",
            b"[1,]",
        ] {
            assert_eq!(stage(bytes), Some(Stage::Parse), "{bytes:?}");
        }
    }
}
