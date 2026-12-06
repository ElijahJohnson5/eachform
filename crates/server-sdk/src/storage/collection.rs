//! A feature's collection declaration compiled for reads and writes, the write-time checks of a
//! record body, and the schema registry entry (`packages/server-sdk/src/storage/
//! collection-schema.ts` and the registry half of `feature-store.ts`).

use eachform_protocol::values::stored_kind_problem;
use eachform_protocol::{CollectionDefinition, Document, validate_value};
use serde_json::{Map, Value, json};

use super::error::{StorageError, StorageErrorCode};
use crate::json::{NotJson, canonical, to_json_data};
use crate::schema::{CompiledSchema, compile_schema};

const MAX_BODY_DEPTH: usize = 32;
const MAX_KIND_PROBLEMS: usize = 5;
const REGEX_KEYWORDS: [&str; 4] = ["pattern", "patternProperties", "propertyNames", "format"];

/// A compiled collection: its declaration as JSON (what the registry stores and digests), the
/// typed definition and the record schema.
#[derive(Debug, Clone)]
pub(crate) struct ResolvedCollection {
    pub(crate) name: String,
    pub(crate) json: Value,
    pub(crate) definition: CollectionDefinition,
    pub(crate) schema: CompiledSchema,
}

/// A keyword whose value is a regular expression, anywhere in a record schema (refused: the
/// record schema is untrusted input to the SDK's validator).
pub(crate) fn regex_keyword(schema: &Value, depth: usize) -> Option<&'static str> {
    if depth > MAX_BODY_DEPTH * 2 {
        return None;
    }
    match schema {
        Value::Array(items) => items.iter().find_map(|item| regex_keyword(item, depth + 1)),
        Value::Object(members) => members.iter().find_map(|(keyword, value)| {
            if let Some(found) = REGEX_KEYWORDS.iter().find(|k| **k == keyword) {
                return Some(*found);
            }
            if keyword == "enum" || keyword == "const" {
                return None;
            }
            match (keyword.as_str(), value) {
                ("properties", Value::Object(children)) => children
                    .values()
                    .find_map(|child| regex_keyword(child, depth + 1)),
                _ => regex_keyword(value, depth + 1),
            }
        }),
        _ => None,
    }
}

/// Compiles one collection declaration.
pub(crate) fn compile_collection(
    feature: &str,
    name: &str,
    declaration: &Value,
) -> Result<ResolvedCollection, StorageError> {
    let label = format!("feature {feature} collection {name}");
    let invalid = |reason: String| StorageError::new(StorageErrorCode::InvalidDeclaration, reason);
    let copy = to_json_data(declaration, crate::json::MAX_JSON_DEPTH)
        .map_err(|_| invalid(format!("{label}: not JSON")))?;
    let mut collections = Map::new();
    collections.insert(name.to_owned(), copy.clone());
    validate_value(
        Document::FeatureStorage,
        &json!({"protocol": 1, "collections": collections}),
    )
    .map_err(|error| invalid(format!("{label}: {error}")))?;
    let definition: CollectionDefinition = serde_json::from_value(copy.clone())
        .map_err(|error| invalid(format!("{label}: {error}")))?;
    let record = &copy["record"];
    if let Some(keyword) = regex_keyword(record, 0) {
        return Err(invalid(format!("{label}: record schema uses `{keyword}`")));
    }
    let schema = compile_schema(record, &label).map_err(|error| invalid(error.to_string()))?;
    Ok(ResolvedCollection {
        name: name.to_owned(),
        json: copy,
        definition,
        schema,
    })
}

fn kind_walk(schema: &Value, value: &Value, path: &str, depth: usize, out: &mut Vec<String>) {
    let Value::Object(members) = schema else {
        return;
    };
    if depth > MAX_BODY_DEPTH {
        return;
    }
    if let Some(problem) = stored_kind_problem(schema, Some(value)) {
        let at = if path.is_empty() { "/" } else { path };
        out.push(format!("{at} {problem}"));
        return;
    }
    if let (Some(Value::Object(properties)), Value::Object(object)) =
        (members.get("properties"), value)
    {
        for (name, child) in properties {
            if let Some(item) = object.get(name) {
                kind_walk(child, item, &format!("{path}/{name}"), depth + 1, out);
            }
        }
    }
    if let (Some(items), Value::Array(values)) = (members.get("items"), value) {
        for (index, item) in values.iter().enumerate() {
            kind_walk(items, item, &format!("{path}/{index}"), depth + 1, out);
        }
    }
}

/// A record body checked for writing: plain JSON (depth 32), an object, at most the
/// collection's `maxRecordBytes` canonically, valid under the record schema, and every value
/// whose schema names a `kind` of that kind.
pub(crate) fn validate_body(
    collection: &ResolvedCollection,
    data: &Value,
) -> Result<Map<String, Value>, StorageError> {
    let body = to_json_data(data, MAX_BODY_DEPTH).map_err(|error| {
        let reason = match error {
            NotJson::TooDeep => "too deep".to_owned(),
            NotJson::Invalid(reason) => reason,
        };
        StorageError::new(StorageErrorCode::InvalidRecord, "record is not plain JSON")
            .with_details(vec![reason])
    })?;
    let Value::Object(body) = body else {
        return Err(StorageError::new(
            StorageErrorCode::InvalidRecord,
            "record must be an object",
        ));
    };
    let max = u64::from(collection.definition.max_record_bytes);
    let size = canonical(&body)
        .map(|bytes| bytes.len())
        .unwrap_or(usize::MAX);
    if u64::try_from(size).unwrap_or(u64::MAX) > max {
        return Err(StorageError::new(
            StorageErrorCode::RecordTooLarge,
            format!("record is larger than {max} bytes"),
        ));
    }
    let object = Value::Object(body);
    if let Some(issue) = collection.schema.first_issue(&object) {
        // A top-level field the problem is about: a missing required one at the root, or the
        // first segment of where the value fails (the TS SDK's `schemaFieldErrors`).
        let field = if issue.path.is_empty() {
            issue.required.clone().map(|name| (name, true))
        } else {
            issue
                .path
                .split('/')
                .nth(1)
                .map(|name| (name.to_owned(), false))
        };
        let detail = format!(
            "{} {}",
            if issue.path.is_empty() {
                "/"
            } else {
                &issue.path
            },
            issue.keyword
        );
        return Err(StorageError::new(
            StorageErrorCode::InvalidRecord,
            format!("record does not match collection {}", collection.name),
        )
        .with_details(vec![detail])
        .with_fields(field.into_iter().collect()));
    }
    let mut problems = Vec::new();
    kind_walk(
        &Value::Object(collection.schema.json.clone()),
        &object,
        "",
        0,
        &mut problems,
    );
    if !problems.is_empty() {
        problems.truncate(MAX_KIND_PROBLEMS);
        let fields = problems
            .iter()
            .filter_map(|p| p.strip_prefix('/'))
            .filter_map(|p| p.split([' ', '/']).next())
            .filter(|f| !f.is_empty())
            .map(|f| (f.to_owned(), false))
            .collect();
        return Err(StorageError::new(
            StorageErrorCode::InvalidRecord,
            format!("record does not match collection {}", collection.name),
        )
        .with_details(problems)
        .with_fields(fields));
    }
    let Value::Object(body) = object else {
        return Err(StorageError::new(
            StorageErrorCode::InvalidRecord,
            "record must be an object",
        ));
    };
    Ok(body)
}

/// A schema registry entry: the latest version, its definition and every version's digest.
#[derive(Debug, Clone)]
pub(crate) struct RegistryEntry {
    pub(crate) latest: u64,
    pub(crate) json: Value,
    pub(crate) definition: CollectionDefinition,
    pub(crate) digests: Map<String, Value>,
}

/// A stored registry entry, or `None` when it is not one.
pub(crate) fn parse_registry(bytes: &[u8]) -> Option<RegistryEntry> {
    let Value::Object(mut value) = serde_json::from_slice::<Value>(bytes).ok()? else {
        return None;
    };
    let latest = value.get("latest")?.as_u64()?;
    let Some(Value::Object(digests)) = value.remove("digests") else {
        return None;
    };
    if !digests.values().all(Value::is_string) {
        return None;
    }
    let json = value.remove("definition")?;
    validate_value(
        Document::FeatureStorage,
        &json!({"protocol": 1, "collections": {"registered": json}}),
    )
    .ok()?;
    let definition = serde_json::from_value(json.clone()).ok()?;
    Some(RegistryEntry {
        latest,
        json,
        definition,
        digests,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn notes() -> Value {
        json!({
            "version": 1,
            "record": {
                "type": "object",
                "additionalProperties": false,
                "properties": {
                    "text": {"type": "string", "maxLength": 20},
                    "due": {"type": "string", "kind": "date"}
                },
                "required": ["text"]
            },
            "indexes": [],
            "maxRecordBytes": 64,
            "maxRecordsPerTenant": 10
        })
    }

    #[test]
    fn compiles_and_validates_bodies() {
        let Ok(collection) = compile_collection("f", "notes", &notes()) else {
            panic!("compiles");
        };
        assert!(validate_body(&collection, &json!({"text": "a"})).is_ok());
        let missing = validate_body(&collection, &json!({})).err();
        assert_eq!(
            missing.map(|e| e.fields),
            Some(vec![("text".to_owned(), true)])
        );
        let kind = validate_body(&collection, &json!({"text": "a", "due": "2025-13-45"})).err();
        assert_eq!(
            kind.map(|e| e.fields),
            Some(vec![("due".to_owned(), false)])
        );
        let large = validate_body(
            &collection,
            &json!({"text": "x".repeat(19), "due": "2025-01-01", "y": 1}),
        );
        assert!(large.is_err());
        let regex = compile_collection(
            "f",
            "notes",
            &json!({"version": 1, "record": {"type": "object", "additionalProperties": false, "properties": {"a": {"type": "string", "pattern": "x"}}}, "indexes": [], "maxRecordBytes": 64, "maxRecordsPerTenant": 1}),
        );
        assert!(regex.is_err());
    }
}
