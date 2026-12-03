//! Cross-reference checks that JSON Schema cannot express. Run only on schema-valid values;
//! mirrored in `packages/protocol/src/semantic.ts`.

use serde_json::{Map, Value};

use crate::documents::Document;
use crate::error::{ProtocolError, Stage};

/// Runs the semantic checks for `doc` on a schema-valid `value`.
///
/// # Errors
///
/// [`Stage::Semantic`] describing the first inconsistency found.
pub fn check_semantics(doc: Document, value: &Value) -> Result<(), ProtocolError> {
    let result = match doc {
        Document::ContractBundle => check_contract_bundle(value),
        Document::FeatureManifest => check_feature_manifest(value),
        Document::GuardEnvelope
        | Document::GuardResult
        | Document::EvaluationOutcome
        | Document::JobBeforeCompleteInputV1 => Ok(()),
    };
    result.map_err(|message| ProtocolError::new(Stage::Semantic, message))
}

fn object<'a>(value: &'a Value, key: &str) -> Result<&'a Map<String, Value>, String> {
    value
        .get(key)
        .and_then(Value::as_object)
        .ok_or_else(|| format!("missing object `{key}`"))
}

fn check_contract_bundle(bundle: &Value) -> Result<(), String> {
    let schemas = object(bundle, "schemas")?;
    let permissions = object(bundle, "permissions")?;
    let sections: [(&str, &[&str]); 5] = [
        ("slots", &["context"]),
        ("resources", &["input", "output"]),
        ("actions", &["input", "output"]),
        ("hooks", &["input"]),
        ("components", &["props"]),
    ];
    for (section, schema_fields) in sections {
        for (name, primitive) in object(bundle, section)? {
            for field in schema_fields {
                let key = primitive.get(*field).and_then(Value::as_str).unwrap_or("");
                if !schemas.contains_key(key) {
                    return Err(format!(
                        "{section}.{name}.{field} references unknown schema `{key}`"
                    ));
                }
            }
            let required = primitive.get("permissions").and_then(Value::as_array);
            for permission in required.into_iter().flatten() {
                let permission = permission.as_str().unwrap_or("");
                if !permissions.contains_key(permission) {
                    return Err(format!(
                        "{section}.{name}.permissions references undeclared permission `{permission}`"
                    ));
                }
            }
        }
    }
    Ok(())
}

fn check_feature_manifest(manifest: &Value) -> Result<(), String> {
    let requires = manifest
        .get("requires")
        .ok_or_else(|| "missing object `requires`".to_owned())?;
    let ui = object(manifest, "ui")?;
    let logic = object(manifest, "logic")?;
    if ui.is_empty() && logic.is_empty() {
        return Err("a feature needs at least one ui or logic entry".to_owned());
    }
    for (field, section) in [("ui", "slots"), ("logic", "hooks")] {
        let required = object(requires, section)?;
        for name in object(manifest, field)?.keys() {
            if !required.contains_key(name) {
                return Err(format!(
                    "{field}.{name} is not listed in requires.{section}"
                ));
            }
        }
    }
    Ok(())
}
