//! The catalog's checks of provider metadata: relationship pointers into a capability's
//! schemas, declared roles, and the diagnostics they produce (as the TS SDK's catalog checks).

use serde_json::{Map, Value, json};

use crate::names::{is_field_pointer, is_lower_camel};
use crate::options::CatalogRelationship;

/// Whether `pointer` (e.g. `/items/id`) names a property path through `schema`.
fn points_into(schema: Option<&Value>, pointer: &str) -> bool {
    let Some(mut current) = schema else {
        return false;
    };
    for segment in pointer.split('/').skip(1) {
        if !current.is_object() {
            return false;
        }
        let properties = if current["type"] == "array" {
            &current["items"]["properties"]
        } else {
            &current["properties"]
        };
        match properties.as_object().and_then(|p| p.get(segment)) {
            Some(next) => current = next,
            None => return false,
        }
    }
    true
}

fn parent_pointer(pointer: &str) -> &str {
    pointer.rfind('/').map_or("", |at| &pointer[..at])
}

/// A provider relationship as a catalog relationship, or why it is left out.
pub(crate) fn check_relationship(
    relationship: &CatalogRelationship,
    entry_schemas: &[(&'static str, String)],
    ids: &[String],
    schemas: &Map<String, Value>,
) -> Result<Value, String> {
    if !is_lower_camel(&relationship.entity) {
        return Err("entity must be a lower camel-case name".to_owned());
    }
    if let Some(target) = relationship.target.as_ref().filter(|t| !ids.contains(t)) {
        return Err(format!(
            "target {target} is not a capability of this catalog"
        ));
    }
    let field = &relationship.field;
    let within = |pointer: &str| {
        entry_schemas
            .iter()
            .any(|(_, key)| points_into(schemas.get(key), pointer))
    };
    if !is_field_pointer(field) || !within(field) {
        let names: Vec<&str> = entry_schemas.iter().map(|(name, _)| *name).collect();
        return Err(format!(
            "field {field} is not a property of its {} schema",
            names.join(" or ")
        ));
    }
    if let Some(label) = &relationship.label
        && (!is_field_pointer(label)
            || !within(label)
            || parent_pointer(label) != parent_pointer(field))
    {
        return Err(format!("label {label} is not a property beside {field}"));
    }
    let mut out = json!({"type": "names", "field": field, "entity": relationship.entity});
    if let Some(target) = &relationship.target {
        out["target"] = json!(target);
    }
    if let Some(label) = &relationship.label {
        out["label"] = json!(label);
    }
    if let Some(description) = &relationship.description {
        out["description"] = json!(description);
    }
    Ok(out)
}

pub(crate) fn diagnostic(
    code: &str,
    severity: &str,
    id: &str,
    message: String,
    fix: String,
) -> Value {
    json!({"code": code, "severity": severity, "capability": id, "message": Value::String(message), "fix": Value::String(fix)})
}

pub(crate) fn fix(kind: &str, name: &str, what: &str) -> String {
    format!("In the {kind} {name} registration, {what}.")
}

/// Declared roles of a capability, or `None` (with a warning) when one is not a server role.
pub(crate) fn capability_roles(
    id: &str,
    roles: Option<&Vec<String>>,
    declared: &[(String, String)],
    diagnostics: &mut Vec<Value>,
) -> Option<Vec<String>> {
    let roles = roles.filter(|r| !r.is_empty())?;
    let unknown: Vec<&str> = if declared.is_empty() {
        Vec::new()
    } else {
        roles
            .iter()
            .filter(|role| !declared.iter().any(|(name, _)| name == *role))
            .map(String::as_str)
            .collect()
    };
    if unknown.is_empty() {
        return Some(roles.clone());
    }
    let list = unknown.join(", ");
    diagnostics.push(diagnostic(
        "catalog.role_undeclared",
        "warning",
        id,
        format!("declared roles of {id} are left out: {list} not in the server's roles"),
        format!(
            "Add {list} to the roles option of createEachformServer, or remove them from catalog.roles."
        ),
    ));
    None
}
