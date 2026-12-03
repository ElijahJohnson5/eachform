//! Signed-request vectors: the same `/protocol/fixtures/signing/vectors.json` is asserted here
//! and in `packages/protocol/src/signing.test.ts`.

#![allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)]

use std::collections::BTreeMap;
use std::path::PathBuf;

use adaptive_protocol::signing::{
    body_sha256_hex, is_timestamp_fresh, parse_runtime_keys, parse_timestamp, sign, signing_string,
    verify,
};
use serde_json::{Map, Value};

fn vectors() -> Value {
    let path = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("../../protocol/fixtures/signing/vectors.json");
    serde_json::from_slice(&std::fs::read(path).unwrap()).unwrap()
}

fn text<'a>(case: &'a Value, key: &str) -> &'a str {
    case[key]
        .as_str()
        .unwrap_or_else(|| panic!("{key} in {case}"))
}

fn from_hex(hex: &str) -> Vec<u8> {
    (0..hex.len())
        .step_by(2)
        .map(|i| u8::from_str_radix(&hex[i..i + 2], 16).unwrap())
        .collect()
}

fn secret(vectors: &Value, key_id: &str) -> Vec<u8> {
    from_hex(text(&vectors["secrets"], key_id))
}

/// Signing string the receiver rebuilds from what it received, or `None` if any field is invalid.
fn rebuild(case: &Map<String, Value>) -> Option<String> {
    let field = |key: &str| case[key].as_str().unwrap();
    let body = from_hex(field("bodyHex"));
    signing_string(
        field("method"),
        field("path"),
        field("timestamp"),
        field("nonce"),
        &body_sha256_hex(&body),
    )
    .ok()
}

#[test]
fn sign_vectors_match() {
    let vectors = vectors();
    for case in vectors["sign"].as_array().unwrap() {
        let name = text(case, "name");
        let body = from_hex(text(case, "bodyHex"));
        assert_eq!(body_sha256_hex(&body), text(case, "bodySha256"), "{name}");
        let input = signing_string(
            text(case, "method"),
            text(case, "path"),
            text(case, "timestamp"),
            text(case, "nonce"),
            text(case, "bodySha256"),
        )
        .unwrap();
        assert_eq!(input, text(case, "signingString"), "{name}");
        let key = secret(&vectors, text(case, "keyId"));
        assert_eq!(
            sign(&key, &input).unwrap(),
            text(case, "signature"),
            "{name}"
        );
        assert!(verify(&key, &input, text(case, "signature")), "{name}");
    }
}

#[test]
fn tampered_requests_fail_verification() {
    let vectors = vectors();
    let bases: BTreeMap<&str, &Value> = vectors["sign"]
        .as_array()
        .unwrap()
        .iter()
        .map(|case| (text(case, "name"), case))
        .collect();
    for case in vectors["verify"].as_array().unwrap() {
        let name = text(case, "name");
        let mut request = bases[text(case, "base")].as_object().unwrap().clone();
        for (key, value) in case["change"].as_object().unwrap() {
            request.insert(key.clone(), value.clone());
        }
        let key = secret(&vectors, request["keyId"].as_str().unwrap());
        let signature = request["signature"].as_str().unwrap();
        let valid = rebuild(&request).is_some_and(|input| verify(&key, &input, signature));
        assert_eq!(valid, case["valid"].as_bool().unwrap(), "{name}");
    }
}

#[test]
fn invalid_inputs_name_the_rejected_field() {
    for case in vectors()["invalidInputs"].as_array().unwrap() {
        let result = signing_string(
            text(case, "method"),
            text(case, "path"),
            text(case, "timestamp"),
            text(case, "nonce"),
            text(case, "bodySha256"),
        );
        let field = result.err().map(|err| err.field());
        assert_eq!(field, case["error"].as_str(), "{}", text(case, "name"));
    }
}

#[test]
fn timestamp_freshness_matches() {
    for case in vectors()["timestamps"].as_array().unwrap() {
        let timestamp = parse_timestamp(text(case, "timestamp")).unwrap();
        let now = case["now"].as_u64().unwrap();
        let fresh = case["fresh"].as_bool().unwrap();
        assert_eq!(is_timestamp_fresh(timestamp, now), fresh, "{case}");
    }
}

#[test]
fn runtime_keys_parse() {
    for case in vectors()["runtimeKeys"].as_array().unwrap() {
        let name = text(case, "name");
        let parsed = parse_runtime_keys(text(case, "value")).ok();
        let expected = case["keys"].as_object().map(|keys| {
            keys.iter()
                .map(|(id, hex)| (id.clone(), from_hex(hex.as_str().unwrap())))
                .collect::<BTreeMap<_, _>>()
        });
        assert_eq!(parsed, expected, "{name}");
    }
}
