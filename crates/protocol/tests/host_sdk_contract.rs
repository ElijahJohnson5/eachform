//! Cross-check of the host-SDK conformance contract cases (`protocol/fixtures/host-sdk/contract.json`,
//! generated from the TypeScript SDK): every recorded contract bundle and capability catalog is a
//! valid protocol document, its digest is the one Rust computes over its RFC 8785 form, and the
//! typed Rust document keeps it byte for byte. A host SDK in Rust then has digests to match that
//! do not depend on the TS canonicalizer.

#![allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)]

use std::path::PathBuf;

use eachform_protocol::{
    CapabilityCatalog, ContractBundle, Document, WireDocument, canonical_json, decode, digest_json,
    parse_document,
};
use serde_json::Value;

fn contract_cases() -> Vec<Value> {
    let path = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("../../protocol/fixtures/host-sdk/contract.json");
    let bytes = std::fs::read(&path).unwrap_or_else(|err| panic!("{}: {err}", path.display()));
    let suite: Value = serde_json::from_slice(&bytes).unwrap();
    suite["cases"].as_array().expect("cases").clone()
}

/// Checks one recorded document and returns its canonical bytes.
fn check<T: WireDocument>(name: &str, doc: Document, recorded: &Value) -> Vec<u8> {
    let digest = recorded["digest"].as_str().expect("digest");
    let value = recorded
        .get("bundle")
        .or_else(|| recorded.get("catalog"))
        .expect("document");
    let bytes = canonical_json(value).unwrap();
    assert_eq!(
        digest_json(value).unwrap().as_str(),
        digest,
        "{name}: {doc:?} digest"
    );
    parse_document(doc, &bytes).unwrap_or_else(|err| panic!("{name}: {doc:?}: {err}"));
    let typed: T = decode(&bytes).unwrap_or_else(|err| panic!("{name}: {doc:?}: {err}"));
    assert_eq!(
        String::from_utf8(canonical_json(&typed).unwrap()).unwrap(),
        String::from_utf8(bytes.clone()).unwrap(),
        "{name}: {doc:?} typed round trip",
    );
    bytes
}

#[test]
fn contract_case_digests_match_the_rust_canonical_form() {
    let cases = contract_cases();
    let mut checked = 0;
    for case in &cases {
        let name = case["name"].as_str().expect("name");
        let expect = &case["expect"];
        if expect.get("refused").is_some() {
            continue;
        }
        check::<ContractBundle>(name, Document::ContractBundle, &expect["contract"]);
        check::<CapabilityCatalog>(name, Document::CapabilityCatalog, &expect["catalog"]);
        assert_eq!(
            expect["catalog"]["catalog"]["contract"], expect["contract"]["digest"],
            "{name}: the catalog names its contract by digest",
        );
        checked += 1;
    }
    assert!(checked > 0, "no contract case with a contract");
}
