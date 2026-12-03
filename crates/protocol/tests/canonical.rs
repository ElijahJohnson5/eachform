//! RFC 8785 vectors from `protocol/fixtures/canonical/rfc8785.json`, shared with the TS package.

#![allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)]

use std::path::PathBuf;

use adaptive_protocol::canonical_json;
use serde_json::Value;

fn vectors() -> Value {
    let path = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("../../protocol/fixtures/canonical/rfc8785.json");
    serde_json::from_slice(&std::fs::read(&path).unwrap()).unwrap()
}

#[test]
fn canonicalizes_rfc8785_documents() {
    let vectors = vectors();
    let documents = vectors["documents"].as_array().unwrap();
    assert!(documents.len() >= 6);
    for case in documents {
        let name = case["name"].as_str().unwrap();
        let input: Value = serde_json::from_str(case["input"].as_str().unwrap()).unwrap();
        let actual = canonical_json(&input).unwrap();
        let expected = case["canonical"].as_str().unwrap();
        assert_eq!(
            String::from_utf8(actual).unwrap(),
            expected,
            "vector {name}"
        );
    }
}

#[test]
fn serializes_rfc8785_appendix_b_numbers() {
    let vectors = vectors();
    let numbers = vectors["numbers"].as_array().unwrap();
    assert_eq!(numbers.len(), 24);
    for case in numbers {
        let bits = u64::from_str_radix(case["ieee754"].as_str().unwrap(), 16).unwrap();
        let actual = canonical_json(&f64::from_bits(bits)).unwrap();
        let expected = case["canonical"].as_str().unwrap();
        assert_eq!(
            String::from_utf8(actual).unwrap(),
            expected,
            "bits {bits:016x}"
        );
    }
}
