//! Cross-document checks: the same `/protocol/fixtures/compatibility` cases are asserted here and
//! in `packages/protocol/src/compat.test.ts`. Both must report exactly the recorded issues, in
//! order.

#![allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)]

use std::path::PathBuf;

use eachform_protocol::{
    Document, FeatureStorage, Issue, UiTree, check_storage_compatibility, check_tree_storage,
    normalize_integers, validate_value,
};
use serde::de::DeserializeOwned;
use serde_json::{Value, json};

fn cases(file: &str) -> Vec<Value> {
    let path = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("../../protocol/fixtures/compatibility")
        .join(file);
    let text = std::fs::read(&path).unwrap_or_else(|err| panic!("{}: {err}", path.display()));
    let fixture: Value = serde_json::from_slice(&text).unwrap();
    fixture["cases"].as_array().unwrap().clone()
}

/// Validates `value` as `doc` and decodes it, as [`eachform_protocol::decode`] would.
fn typed<T: DeserializeOwned>(doc: Document, name: &str, value: &Value) -> T {
    validate_value(doc, value).unwrap_or_else(|err| panic!("{name}: {err}"));
    let mut value = value.clone();
    normalize_integers(&mut value);
    serde_json::from_value(value).unwrap()
}

fn as_json(issues: &[Issue]) -> Value {
    issues
        .iter()
        .map(|issue| json!({"code": issue.code.as_str(), "at": issue.at}))
        .collect()
}

#[test]
fn collection_compatibility_cases() {
    let cases = cases("collections.json");
    assert!(cases.len() > 10);
    let mut failures = Vec::new();
    for case in &cases {
        let name = case["name"].as_str().unwrap();
        let previous: FeatureStorage = typed(Document::FeatureStorage, name, &case["previous"]);
        let next: FeatureStorage = typed(Document::FeatureStorage, name, &case["next"]);
        let issues = as_json(&check_storage_compatibility(&previous, &next));
        if issues != case["issues"] {
            failures.push(format!("{name}: got {issues}"));
        }
    }
    assert!(failures.is_empty(), "{failures:#?}");
}

#[test]
fn tree_storage_cases() {
    let cases = cases("ui-tree-storage.json");
    assert!(cases.len() > 10);
    let mut failures = Vec::new();
    for case in &cases {
        let name = case["name"].as_str().unwrap();
        let tree: UiTree = typed(Document::UiTree, name, &case["tree"]);
        let storage: FeatureStorage = typed(Document::FeatureStorage, name, &case["storage"]);
        let issues = as_json(&check_tree_storage(&tree, &storage));
        if issues != case["issues"] {
            failures.push(format!("{name}: got {issues}"));
        }
    }
    assert!(failures.is_empty(), "{failures:#?}");
}

/// Every record schema in a valid `feature-storage` fixture is a JSON Schema 2020-12 document
/// (meta-schema valid, compiles offline). TS compiles the same schemas with Ajv strict mode.
#[test]
fn record_schemas_are_valid_2020_12_schemas() {
    let dir = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("../../protocol/fixtures/valid/feature-storage");
    let mut checked = 0;
    for entry in std::fs::read_dir(dir).unwrap() {
        let path = entry.unwrap().path();
        let storage: Value = serde_json::from_slice(&std::fs::read(&path).unwrap()).unwrap();
        for (name, collection) in storage["collections"].as_object().unwrap() {
            let mut record = collection["record"].clone();
            record["$schema"] = json!("https://json-schema.org/draft/2020-12/schema");
            jsonschema::meta::validate(&record)
                .unwrap_or_else(|err| panic!("{}: {name}: {err}", path.display()));
            jsonschema::options()
                .offline()
                .build(&record)
                .unwrap_or_else(|err| panic!("{}: {name}: {err}", path.display()));
            checked += 1;
        }
    }
    assert!(checked > 16);
}
