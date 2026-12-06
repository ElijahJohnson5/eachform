//! The catalog `storage` section (ADR-0016): what the plan compiler supports for feature-owned
//! collections, plus the access classes of each slot that has some, each page surface and each
//! replaceable region.

use serde_json::{Map, Value, json};

use crate::registry::{RegisteredAccessClass, Registry};

/// The fixed support this SDK's renderer and submit checks implement (the TS SDK's
/// `STORAGE_SUPPORT`).
fn fixed_support() -> Value {
    json!({
        "viewKinds": ["action", "board", "create", "detail", "edit", "list", "summary"],
        "fieldTypes": [
            "boolean", "enum", "integer", "number", "string",
            "date", "dateTime", "longText", "money", "reference"
        ],
        "expressions": ["conditions", "computed"],
        "limits": {
            "collections": 16,
            "fieldsPerCollection": 64,
            "indexes": 4,
            "maxRecordBytes": 65_536,
            "maxRecordsPerTenant": 1_000_000,
            "listLimit": 50,
            "whereFields": 2,
            "viewsPerPage": 4,
            "formsPerPage": 4,
            "textLength": 500,
            "summaryTiles": 6,
            "summaryGroups": 2,
            "summaryGroupTop": 12,
            "boardColumns": 12,
            "boardMoves": 12,
            "boardCardFields": 5
        }
    })
}

/// An access class as the catalog describes it (never its authorization).
fn catalog_access_class<H>(class: &RegisteredAccessClass<H>) -> Value {
    let mut operations = class.operations.clone();
    operations.sort();
    let mut anchor = json!({ "entity": class.entity });
    if let Some(context) = &class.context {
        anchor["context"] = json!(context);
    }
    let mut out = json!({
        "description": class.description,
        "anchor": anchor,
        "operations": operations,
    });
    let roles: Map<String, Value> = class
        .roles
        .iter()
        .filter(|(_, names)| !names.is_empty())
        .map(|(operation, names)| (operation.clone(), json!(names)))
        .collect();
    if !roles.is_empty() {
        out["roles"] = Value::Object(roles);
    }
    if let Some(writable) = &class.writable {
        out["writable"] = json!({
            "field": writable.field,
            "not": writable.not,
            "description": writable.description,
        });
    }
    out
}

fn access_classes<H>(classes: &[RegisteredAccessClass<H>]) -> Value {
    let mut named: Vec<&RegisteredAccessClass<H>> = classes.iter().collect();
    named.sort_by(|a, b| a.name.cmp(&b.name));
    Value::Object(
        named
            .into_iter()
            .map(|class| (class.name.clone(), catalog_access_class(class)))
            .collect(),
    )
}

pub(crate) fn storage_support<H>(registry: &Registry<H>) -> Value {
    let mut surfaces = Map::new();
    for slot in registry
        .slots
        .iter()
        .filter(|s| !s.access_classes.is_empty())
    {
        surfaces.insert(
            slot.name.clone(),
            json!({ "accessClasses": access_classes(&slot.access_classes) }),
        );
    }
    for surface in &registry.page_surfaces {
        let mut out = json!({ "accessClasses": access_classes(&surface.access_classes) });
        if let Some(record_context) = &surface.record_context {
            out["recordContext"] = json!(record_context);
        }
        surfaces.insert(surface.name.clone(), out);
    }
    for slot in &registry.slots {
        if let Some(region) = &slot.region {
            surfaces.insert(
                slot.name.clone(),
                json!({ "accessClasses": access_classes(&region.access_classes) }),
            );
        }
    }
    let mut support = fixed_support();
    support["surfaces"] = Value::Object(surfaces);
    support
}
