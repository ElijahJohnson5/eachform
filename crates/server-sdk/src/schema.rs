//! Host schemas: JSON Schema 2020-12 as `serde_json::Value`, copied into the protocol's number
//! model, protocol references bundled, and compiled once at registration the way the runtime
//! compiles contract schemas (draft 2020-12, offline, formats as annotations).

use std::fmt;
use std::sync::Arc;

use jsonschema::{Draft, Validator};
use serde_json::{Map, Value};

use crate::error::ConfigError;
use crate::json::{MAX_JSON_DEPTH, NotJson, to_json_data};
use crate::protocol_refs::bundle_protocol_references;

const SCHEMA_DIALECT: &str = "https://json-schema.org/draft/2020-12/schema";
const MAX_REPORTED_ERRORS: usize = 5;

/// A host schema ready for the contract and for validation.
#[derive(Clone)]
pub(crate) struct CompiledSchema {
    /// Plain JSON Schema as exported in the contract bundle.
    pub(crate) json: Map<String, Value>,
    validator: Arc<Validator>,
}

impl fmt::Debug for CompiledSchema {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("CompiledSchema")
            .field("json", &self.json)
            .finish_non_exhaustive()
    }
}

impl CompiledSchema {
    /// `None` when `value` is valid, else up to five short errors (locations, never values).
    pub(crate) fn check(&self, value: &Value) -> Option<Vec<String>> {
        let errors: Vec<String> = self
            .validator
            .iter_errors(value)
            .take(MAX_REPORTED_ERRORS)
            .map(|error| {
                let location = error.instance_path().to_string();
                let location = if location.is_empty() {
                    "/".to_owned()
                } else {
                    location
                };
                format!("{location} {}", error.kind().keyword())
            })
            .collect();
        if errors.is_empty() {
            None
        } else {
            Some(errors)
        }
    }
}

/// Normalizes and compiles a registration schema; `label` (e.g. `resource jobs.get input`)
/// prefixes every error.
/// The first problem a schema finds in a value: where, and the property a `required` names.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct SchemaIssue {
    /// JSON Pointer of the value (`""` for the root).
    pub(crate) path: String,
    /// The missing property, for `required`.
    pub(crate) required: Option<String>,
    pub(crate) keyword: String,
}

impl CompiledSchema {
    /// The first problem, as the TS SDK's validator reports it (one error, not all).
    pub(crate) fn first_issue(&self, value: &Value) -> Option<SchemaIssue> {
        let error = self.validator.iter_errors(value).next()?;
        let required = match error.kind() {
            jsonschema::error::ValidationErrorKind::Required { property } => {
                property.as_str().map(str::to_owned)
            }
            _ => None,
        };
        Some(SchemaIssue {
            path: error.instance_path().to_string(),
            required,
            keyword: error.kind().keyword().to_owned(),
        })
    }
}

pub(crate) fn compile_schema(source: &Value, label: &str) -> Result<CompiledSchema, ConfigError> {
    let copy = match to_json_data(source, MAX_JSON_DEPTH) {
        Ok(copy) => copy,
        Err(NotJson::TooDeep) => {
            return Err(ConfigError::new(format!(
                "{label}: schema is not plain JSON (nesting deeper than {MAX_JSON_DEPTH})"
            )));
        }
        Err(NotJson::Invalid(reason)) => {
            return Err(ConfigError::new(format!(
                "{label}: schema is not plain JSON ({reason})"
            )));
        }
    };
    let Value::Object(json) = copy else {
        return Err(ConfigError::new(format!(
            "{label}: schema must be an object"
        )));
    };
    if json
        .get("$schema")
        .is_some_and(|dialect| dialect.as_str() != Some(SCHEMA_DIALECT))
    {
        return Err(ConfigError::new(format!(
            "{label}: $schema must be {SCHEMA_DIALECT}"
        )));
    }
    let json = bundle_protocol_references(&json)
        .map_err(|reason| ConfigError::new(format!("{label}{reason}")))?;
    let validator = jsonschema::options()
        .with_draft(Draft::Draft202012)
        .offline()
        .should_validate_formats(false)
        .build(&Value::Object(json.clone()))
        .map_err(|error| ConfigError::new(format!("{label}: invalid JSON Schema ({error})")))?;
    Ok(CompiledSchema {
        json,
        validator: Arc::new(validator),
    })
}

/// The names of a context schema's `properties`.
pub(crate) fn context_properties(schema: &Map<String, Value>) -> Vec<String> {
    schema
        .get("properties")
        .and_then(Value::as_object)
        .map(|properties| properties.keys().cloned().collect())
        .unwrap_or_default()
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn compiles_and_checks() {
        let schema = compile_schema(
            &json!({"type": "object", "required": ["a"], "properties": {"a": {"type": "integer"}}}),
            "t",
        );
        let Ok(schema) = schema else {
            panic!("does not compile");
        };
        assert!(schema.check(&json!({"a": 1})).is_none());
        assert!(schema.check(&json!({"a": 1.0})).is_none());
        assert_eq!(
            schema.check(&json!({})),
            Some(vec!["/ required".to_owned()])
        );
    }

    #[test]
    fn refuses_other_dialects_and_non_objects() {
        assert!(
            compile_schema(
                &json!({"$schema": "http://json-schema.org/draft-07/schema#"}),
                "t"
            )
            .is_err()
        );
        assert!(compile_schema(&json!(true), "t").is_err());
        assert!(compile_schema(&json!({"$ref": "https://example.com/s.json"}), "t").is_err());
    }
}
