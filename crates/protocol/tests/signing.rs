//! Signed-request vectors: the same `/protocol/fixtures/signing/vectors.json` is asserted here
//! and in `packages/protocol/src/signing.test.ts`.

#![allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)]

use std::collections::BTreeMap;
use std::path::PathBuf;

use adaptive_protocol::signing::{
    self, ResponseKey, ResponseSigningInput, body_sha256_hex, is_timestamp_fresh,
    parse_runtime_keys, parse_timestamp, sign, sign_response, signing_string, verify,
    verify_response,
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

fn response_key(vectors: &Value, key_id: &str) -> ResponseKey {
    ResponseKey::derive(&secret(vectors, key_id)).unwrap()
}

/// Response string to sign the SDK rebuilds from what it sent and received, or `None` if any
/// field is invalid.
fn response_input(case: &Map<String, Value>) -> Option<String> {
    let field = |key: &str| case[key].as_str().unwrap();
    let body = from_hex(field("responseBodyHex"));
    let response_body_sha256 = body_sha256_hex(&body);
    ResponseSigningInput {
        key_id: field("keyId"),
        status: u16::try_from(case["status"].as_u64().unwrap()).unwrap(),
        method: field("method"),
        path: field("path"),
        timestamp: field("timestamp"),
        nonce: field("nonce"),
        request_body_sha256: field("requestBodySha256"),
        response_body_sha256: &response_body_sha256,
    }
    .signing_string()
    .ok()
}

#[test]
fn response_keys_match() {
    let vectors = vectors();
    let derivation = &vectors["responseKeys"];
    assert_eq!(
        text(derivation, "salt").as_bytes(),
        signing::RESPONSE_KEY_SALT
    );
    assert_eq!(
        text(derivation, "info").as_bytes(),
        signing::RESPONSE_KEY_INFO
    );
    for (key_id, hex) in derivation["keys"].as_object().unwrap() {
        let key = response_key(&vectors, key_id);
        assert_eq!(
            key.as_bytes().as_slice(),
            from_hex(hex.as_str().unwrap()),
            "{key_id}"
        );
    }
}

#[test]
fn response_sign_vectors_match() {
    let vectors = vectors();
    for case in vectors["responseSign"].as_array().unwrap() {
        let name = text(case, "name");
        let body = from_hex(text(case, "responseBodyHex"));
        assert_eq!(
            body_sha256_hex(&body),
            text(case, "responseBodySha256"),
            "{name}"
        );
        let input = response_input(case.as_object().unwrap()).unwrap();
        assert_eq!(input, text(case, "signingString"), "{name}");
        let key = response_key(&vectors, text(case, "keyId"));
        assert_eq!(
            sign_response(&key, &input),
            text(case, "signature"),
            "{name}"
        );
        assert!(
            verify_response(&key, &input, Some(text(case, "signature"))),
            "{name}"
        );
    }
}

#[test]
fn tampered_responses_fail_verification() {
    let vectors = vectors();
    let bases: BTreeMap<&str, &Value> = vectors["responseSign"]
        .as_array()
        .unwrap()
        .iter()
        .map(|case| (text(case, "name"), case))
        .collect();
    for case in vectors["responseVerify"].as_array().unwrap() {
        let name = text(case, "name");
        let mut response = bases[text(case, "base")].as_object().unwrap().clone();
        for (key, value) in case["change"].as_object().unwrap() {
            response.insert(key.clone(), value.clone());
        }
        let verify_with = response
            .get("verifyWith")
            .unwrap_or(&response["keyId"])
            .as_str()
            .unwrap();
        let key = response_key(&vectors, verify_with);
        let signature = response["signature"].as_str();
        let valid =
            response_input(&response).is_some_and(|input| verify_response(&key, &input, signature));
        assert_eq!(valid, case["valid"].as_bool().unwrap(), "{name}");
    }
}

#[test]
fn invalid_response_inputs_name_the_rejected_field() {
    for case in vectors()["responseInvalidInputs"].as_array().unwrap() {
        let result = ResponseSigningInput {
            key_id: text(case, "keyId"),
            status: u16::try_from(case["status"].as_u64().unwrap()).unwrap(),
            method: text(case, "method"),
            path: text(case, "path"),
            timestamp: text(case, "timestamp"),
            nonce: text(case, "nonce"),
            request_body_sha256: text(case, "requestBodySha256"),
            response_body_sha256: text(case, "responseBodySha256"),
        }
        .signing_string();
        let field = result.err().map(|err| err.field());
        assert_eq!(field, case["error"].as_str(), "{}", text(case, "name"));
    }
}

#[test]
fn a_response_mac_is_never_a_request_signature() {
    // Same secret, same bytes: requests key HMAC with the raw secret, responses with the
    // HKDF-derived key, so neither tag is valid in the other scheme.
    let vectors = vectors();
    let case = &vectors["responseSign"][0];
    let input = text(case, "signingString");
    let secret = secret(&vectors, text(case, "keyId"));
    assert!(!verify(&secret, input, text(case, "signature")));
    let request_tag = sign(&secret, input).unwrap();
    let key = response_key(&vectors, text(case, "keyId"));
    assert!(!verify_response(&key, input, Some(&request_tag)));
}
