//! Checks of the other documents: contracts, manifests, catalogs, storage, local installations,
//! navigation and submit results.

use std::collections::BTreeSet;

use serde_json::{Map, Value};

use super::panels::{PanelKind, check_single_panel};
use super::{MAX_RECORD_BODY_BYTES, array, object, str_of};
use crate::canonical::canonical_json;
use crate::sequence;

/// Checks a schema-valid `feature-record`: `updatedAt` is not before `createdAt` (the fixed
/// timestamp format orders like its text) and the body is at most 64 KiB in canonical form.
pub(super) fn check_feature_record(record: &Value) -> Result<(), String> {
    if str_of(record, "updatedAt") < str_of(record, "createdAt") {
        return Err("updatedAt is before createdAt".to_owned());
    }
    let body = record.get("body").unwrap_or(&Value::Null);
    let size = canonical_json(body).map_err(|err| err.to_string())?.len();
    if size > MAX_RECORD_BODY_BYTES {
        return Err(format!(
            "the record body is larger than {MAX_RECORD_BODY_BYTES} bytes"
        ));
    }
    Ok(())
}

pub(super) fn check_local_installation_config(config: &Value) -> Result<(), String> {
    let features = object(config, "features")?;
    let mut seen = BTreeSet::new();
    for (index, installation) in array(config.get("installations")).iter().enumerate() {
        let feature = installation
            .get("feature")
            .and_then(Value::as_str)
            .unwrap_or("");
        if !features.contains_key(feature) {
            return Err(format!(
                "installations[{index}].feature `{feature}` is not in features"
            ));
        }
        let tenant = installation
            .get("tenantId")
            .and_then(Value::as_str)
            .unwrap_or("");
        if !seen.insert((tenant, feature)) {
            return Err(format!(
                "installations[{index}]: duplicate installation {tenant} {feature}"
            ));
        }
        let granted = array(installation.get("collections"));
        let operations = installation
            .get("collectionOperations")
            .and_then(Value::as_object);
        for collection in operations.into_iter().flat_map(Map::keys) {
            if !granted.iter().any(|name| name.as_str() == Some(collection)) {
                return Err(format!(
                    "installations[{index}].collectionOperations.{collection} is not a granted collection"
                ));
            }
        }
    }
    Ok(())
}

pub(super) fn check_contract_bundle(bundle: &Value) -> Result<(), String> {
    let schemas = object(bundle, "schemas")?;
    let permissions = object(bundle, "permissions")?;
    let sections: [(&str, &[&str]); 6] = [
        ("slots", &["context"]),
        ("resources", &["input", "output"]),
        ("actions", &["input", "output"]),
        ("hooks", &["input"]),
        ("components", &["props"]),
        // Optional (omitted when empty): checked only when present.
        ("pageSurfaces", &["context"]),
    ];
    let empty = Map::new();
    for (section, schema_fields) in sections {
        let primitives = if section == "pageSurfaces" && bundle.get(section).is_none() {
            &empty
        } else {
            object(bundle, section)?
        };
        for (name, primitive) in primitives {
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
    // A region's blocks are declared components (ADR-0031).
    let components = object(bundle, "components")?;
    for (name, slot) in object(bundle, "slots")? {
        let blocks = slot.get("region").map(|region| array(region.get("blocks")));
        for block in blocks.into_iter().flatten() {
            let block = block.as_str().unwrap_or("");
            if !components.contains_key(block) {
                return Err(format!(
                    "slots.{name}.region.blocks names `{block}`, which is not a component"
                ));
            }
        }
    }
    // Menus (ADR-0041).
    let page_surfaces = bundle
        .get("pageSurfaces")
        .and_then(Value::as_object)
        .unwrap_or(&empty);
    super::menu::check_contract_menus(object(bundle, "slots")?, page_surfaces)
}

pub(super) fn check_feature_manifest(manifest: &Value) -> Result<(), String> {
    let requires = manifest
        .get("requires")
        .ok_or_else(|| "missing object `requires`".to_owned())?;
    let ui = object(manifest, "ui")?;
    let logic = object(manifest, "logic")?;
    let empty = Map::new();
    let pages = manifest
        .get("pages")
        .and_then(Value::as_object)
        .unwrap_or(&empty);
    if ui.is_empty() && logic.is_empty() && pages.is_empty() {
        return Err("a feature needs at least one ui, logic or pages entry".to_owned());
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
    let surfaces = requires
        .get("pageSurfaces")
        .and_then(Value::as_object)
        .unwrap_or(&empty);
    let mut slugs = BTreeSet::new();
    for (id, page) in pages {
        let surface = str_of(page, "surface");
        if !surfaces.contains_key(surface) {
            return Err(format!(
                "pages.{id}.surface `{surface}` is not listed in requires.pageSurfaces"
            ));
        }
        let slug = str_of(page, "slug");
        if !slugs.insert(slug) {
            return Err(format!("pages.{id}.slug `{slug}` is used twice"));
        }
    }
    check_page_parents(pages)
}

/// Most pages in one chain of parents (ADR-0039): a top page and two below it.
pub(super) const MAX_PAGE_DEPTH: usize = 3;

/// Page parents (ADR-0039): another page of the manifest on the same surface, never for a page
/// in the navigation, ending at a top page within [`MAX_PAGE_DEPTH`] pages.
fn check_page_parents(pages: &Map<String, Value>) -> Result<(), String> {
    for (id, page) in pages {
        let Some(parent) = page.get("parent").and_then(Value::as_str) else {
            continue;
        };
        if page.get("navigation").is_some() {
            return Err(format!(
                "pages.{id}: a page in the navigation is a top page and has no parent"
            ));
        }
        let Some(above) = pages.get(parent).filter(|_| parent != id) else {
            return Err(format!(
                "pages.{id}.parent `{parent}` is not another page of this feature"
            ));
        };
        if str_of(above, "surface") != str_of(page, "surface") {
            return Err(format!(
                "pages.{id}.parent `{parent}` is on another page surface"
            ));
        }
        let mut depth = 1;
        let mut up = Some(id.as_str());
        while let Some(current) = up {
            up = pages
                .get(current)
                .and_then(|page| page.get("parent"))
                .and_then(Value::as_str);
            if up.is_some() {
                depth += 1;
            }
            if depth > MAX_PAGE_DEPTH {
                return Err(format!(
                    "pages.{id}: its parents form a cycle or a chain of more than {MAX_PAGE_DEPTH} pages"
                ));
            }
        }
    }
    Ok(())
}

/// Navigation entries: unique (feature, page) and unique slugs.
pub(super) fn check_navigation_resolution(document: &Value) -> Result<(), String> {
    let mut pages = BTreeSet::new();
    let mut slugs = BTreeSet::new();
    for (index, entry) in array(document.get("entries")).iter().enumerate() {
        let feature = str_of(entry, "feature");
        let page = str_of(entry, "page");
        if !pages.insert((feature, page)) {
            return Err(format!("entries[{index}]: duplicate page {feature}/{page}"));
        }
        let slug = str_of(entry, "slug");
        if !slugs.insert(slug) {
            return Err(format!("entries[{index}]: duplicate slug {slug}"));
        }
    }
    Ok(())
}

/// Checks a schema-valid `capability-catalog`: keys are `<kind>:<name>` of their capability,
/// schema references resolve in `schemas`, and relationship targets and diagnostic subjects are
/// capabilities of the catalog.
pub(super) fn check_capability_catalog(catalog: &Value) -> Result<(), String> {
    let capabilities = object(catalog, "capabilities")?;
    let schemas = object(catalog, "schemas")?;
    for (id, capability) in capabilities {
        let expected = format!(
            "{}:{}",
            str_of(capability, "kind"),
            str_of(capability, "name")
        );
        if *id != expected {
            return Err(format!(
                "capabilities.{id} is not keyed by its kind and name"
            ));
        }
        let action = str_of(capability, "kind") == "action";
        let effect = capability.get("effect").is_some();
        if effect && !action {
            return Err(format!(
                "capabilities.{id}.effect: only action capabilities have an effect"
            ));
        }
        if action && !effect && capability.get("authorable") == Some(&Value::Bool(true)) {
            return Err(format!(
                "capabilities.{id} is an authorable action without an effect"
            ));
        }
        if capability.get("menu").is_some() && str_of(capability, "kind") != "slot" {
            return Err(format!(
                "capabilities.{id}.menu: only a slot is a menu (ADR-0041)"
            ));
        }
        if let Some(roles) = capability.get("schemas").and_then(Value::as_object) {
            for (role, key) in roles {
                let key = key.as_str().unwrap_or("");
                if !schemas.contains_key(key) {
                    return Err(format!(
                        "capabilities.{id}.schemas.{role} references unknown schema `{key}`"
                    ));
                }
            }
        }
        for (index, relationship) in array(capability.get("relationships")).iter().enumerate() {
            if let Some(target) = relationship.get("target").and_then(Value::as_str)
                && !capabilities.contains_key(target)
            {
                return Err(format!(
                    "capabilities.{id}.relationships[{index}].target `{target}` is not a capability"
                ));
            }
        }
    }
    let version = catalog.get("catalogVersion").and_then(Value::as_u64);
    let storage = catalog.get("storage");
    if (version == Some(2)) != storage.is_some_and(Value::is_object) {
        return Err("`storage` is present exactly in catalog version 2".to_owned());
    }
    let surfaces = storage
        .and_then(|storage| storage.get("surfaces"))
        .and_then(Value::as_object);
    for (surface, support) in surfaces.into_iter().flatten() {
        // Page surfaces, and slots whose panels list records through access classes.
        if !capabilities.contains_key(&format!("pageSurface:{surface}"))
            && !capabilities.contains_key(&format!("slot:{surface}"))
        {
            return Err(format!(
                "storage.surfaces.{surface} is not a page surface or slot capability"
            ));
        }
        // Writable anchors (ADR-0039) describe the writes the class allows.
        let classes = support.get("accessClasses").and_then(Value::as_object);
        for (name, class) in classes.into_iter().flatten() {
            let writes = array(class.get("operations"))
                .iter()
                .any(|operation| matches!(operation.as_str(), Some("create" | "update")));
            if class.get("writable").is_some() && !writes {
                return Err(format!(
                    "storage.surfaces.{surface}.accessClasses.{name}.writable describes writes the class does not allow"
                ));
            }
        }
    }
    for (index, diagnostic) in array(catalog.get("diagnostics")).iter().enumerate() {
        let subject = str_of(diagnostic, "capability");
        if !capabilities.contains_key(subject) {
            return Err(format!(
                "diagnostics[{index}].capability `{subject}` is not a capability"
            ));
        }
    }
    Ok(())
}

/// Field types an index may name.
const INDEXABLE_TYPES: [&str; 3] = ["string", "integer", "boolean"];

/// Checks a schema-valid `feature-storage`: `required` names declared properties at every level,
/// and indexes name top-level scalar properties.
pub(super) fn check_feature_storage(storage: &Value) -> Result<(), String> {
    for (name, collection) in object(storage, "collections")? {
        let record = collection.get("record").unwrap_or(&Value::Null);
        check_required_fields(record, &format!("collections.{name}.record"))?;
        super::field_kinds::check_field_kinds(record, &format!("collections.{name}.record"))?;
        let properties = object(record, "properties")?;
        for index in array(collection.get("indexes")) {
            let field = index.as_str().unwrap_or("");
            let kind = properties
                .get(field)
                .and_then(|schema| schema.get("type"))
                .and_then(Value::as_str);
            match kind {
                None => {
                    return Err(format!(
                        "collections.{name}.indexes: `{field}` is not a property"
                    ));
                }
                Some(kind) if !INDEXABLE_TYPES.contains(&kind) => {
                    return Err(format!(
                        "collections.{name}.indexes: `{field}` is a {kind}, not a string, integer or boolean"
                    ));
                }
                Some(_) => {}
            }
        }
        if let Some(anchor) = collection
            .get("access")
            .and_then(|access| access.get("anchor"))
            .and_then(Value::as_str)
        {
            let is_string = properties
                .get(anchor)
                .and_then(|schema| schema.get("type"))
                .and_then(Value::as_str)
                == Some("string");
            let required = array(record.get("required"))
                .iter()
                .any(|field| field.as_str() == Some(anchor));
            if !is_string || !required {
                return Err(format!(
                    "collections.{name}.access.anchor: `{anchor}` is not a required string property"
                ));
            }
        }
    }
    Ok(())
}

/// Every `required` entry of a record or field schema, and of the schemas nested in it, names
/// one of its `properties`.
fn check_required_fields(schema: &Value, path: &str) -> Result<(), String> {
    let properties = schema.get("properties").and_then(Value::as_object);
    for field in array(schema.get("required")) {
        let field = field.as_str().unwrap_or("");
        if !properties.is_some_and(|properties| properties.contains_key(field)) {
            return Err(format!("{path}.required: `{field}` is not a property"));
        }
    }
    for (name, property) in properties.into_iter().flatten() {
        check_required_fields(property, &format!("{path}.properties.{name}"))?;
    }
    if let Some(items) = schema.get("items") {
        check_required_fields(items, &format!("{path}.items"))?;
    }
    Ok(())
}

/// Checks a schema-valid `submit-problem`: `current` exactly with `version_conflict` (409),
/// `errors` only with `invalid_values` (422), `reasons` only with `action_blocked`, and the
/// refreshed panel passes the `slot-response` panel checks.
pub(super) fn check_submit_problem(problem: &Value) -> Result<(), String> {
    let code = str_of(problem, "code");
    let status = problem.get("status").and_then(Value::as_u64).unwrap_or(0);
    let conflict = code == "version_conflict";
    if conflict != problem.get("current").is_some() {
        return Err("`current` is present exactly with version_conflict".to_owned());
    }
    if conflict && status != 409 {
        return Err("version_conflict has status 409".to_owned());
    }
    if problem.get("errors").is_some() && (code != "invalid_values" || status != 422) {
        return Err("`errors` only with invalid_values (422)".to_owned());
    }
    if problem.get("reasons").is_some() && code != "action_blocked" {
        return Err("`reasons` only with action_blocked".to_owned());
    }
    sequence::check_problem_steps(problem, code)?;
    check_single_panel(problem, PanelKind::Response)
}

/// Checks a schema-valid `submit-response`: a sequence's steps all succeeded, and the panel.
pub(super) fn check_submit_response(response: &Value) -> Result<(), String> {
    sequence::check_response_steps(response)?;
    check_single_panel(response, PanelKind::Response)
}
