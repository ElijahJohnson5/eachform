//! JSON Schema (draft 2020-12) validation against the embedded protocol schemas.
//!
//! All schemas are registered by `$id` in one offline registry; nothing is ever fetched. Formats
//! are annotations only (the 2020-12 default), matching the TypeScript validator. Validators are
//! compiled once per process.

use std::collections::BTreeMap;
use std::sync::OnceLock;

use jsonschema::{Draft, Registry, Validator};
use serde_json::{Value, json};

use crate::documents::{Document, SCHEMA_BASE_URI, SCHEMA_FILES};
use crate::error::{ProtocolError, Stage};

/// Maximum number of schema errors included in an error message.
const MAX_REPORTED_ERRORS: usize = 5;

type Validators = BTreeMap<Document, Validator>;

fn build_validators() -> Result<Validators, String> {
    let mut resources = Vec::with_capacity(SCHEMA_FILES.len());
    for (path, text) in SCHEMA_FILES {
        let schema: Value =
            serde_json::from_str(text).map_err(|err| format!("{path} is not JSON: {err}"))?;
        resources.push((format!("{SCHEMA_BASE_URI}{path}"), schema));
    }
    let registry = Registry::new()
        .extend(resources)
        .and_then(jsonschema::RegistryBuilder::prepare)
        .map_err(|err| format!("schema registry: {err}"))?;
    let mut validators = BTreeMap::new();
    for doc in Document::ALL {
        let root = json!({
            "$schema": "https://json-schema.org/draft/2020-12/schema",
            "$ref": doc.schema_id(),
        });
        let validator = jsonschema::options()
            .with_draft(Draft::Draft202012)
            .offline()
            .should_validate_formats(false)
            .with_registry(&registry)
            .build(&root)
            .map_err(|err| format!("{}: {err}", doc.name()))?;
        validators.insert(doc, validator);
    }
    Ok(validators)
}

fn validators() -> Result<&'static Validators, ProtocolError> {
    static VALIDATORS: OnceLock<Result<Validators, String>> = OnceLock::new();
    VALIDATORS
        .get_or_init(build_validators)
        .as_ref()
        .map_err(|err| {
            // Fail closed: if the embedded schemas cannot compile, nothing validates.
            ProtocolError::new(
                Stage::Schema,
                format!("protocol schemas unavailable: {err}"),
            )
        })
}

/// Validates `value` against the JSON Schema of `doc` (no semantic checks).
///
/// # Errors
///
/// [`Stage::Schema`] with up to five error descriptions.
pub fn validate_schema(doc: Document, value: &Value) -> Result<(), ProtocolError> {
    let validator = validators()?
        .get(&doc)
        .ok_or_else(|| ProtocolError::new(Stage::Schema, "no validator for document"))?;
    let mut errors = Vec::new();
    let mut locations = Vec::new();
    for err in validator.iter_errors(value).take(MAX_REPORTED_ERRORS) {
        let location = err.instance_path().to_string();
        errors.push(format!("{location}: {err}"));
        let location = if location.is_empty() {
            "/".to_owned()
        } else {
            location
        };
        if !locations.contains(&location) {
            locations.push(location);
        }
    }
    if errors.is_empty() {
        Ok(())
    } else {
        Err(ProtocolError::new(Stage::Schema, errors.join("; ")).with_locations(locations))
    }
}
