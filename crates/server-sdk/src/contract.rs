//! The contract bundle: what the host offers, as the runtime and the control plane see it
//! (names, versions, descriptions, schemas, permissions; never resolvers or secrets).

use eachform_protocol::{Document, PROTOCOL_VERSION, digest_bytes, parse_document};
use serde_json::{Map, Value, json};

use crate::error::ConfigError;
use crate::json::canonical;
use crate::registry::{RegisteredMenu, Registry};

/// A validated contract bundle, its canonical JSON and digest.
#[derive(Debug, Clone, PartialEq)]
pub struct ExportedContract {
    /// The validated `contract-bundle` document.
    pub bundle: Value,
    /// RFC 8785 canonical JSON of `bundle`; `digest` is over its UTF-8 bytes.
    pub canonical_json: String,
    /// `sha256:` digest of the canonical bytes. Detects change, not compatibility.
    pub digest: String,
}

/// Schema keys are `<section>.<name>.<field>`, e.g. `resource.jobs.get.input`.
pub(crate) fn schema_key(section: &str, name: &str, field: &str) -> String {
    format!("{section}.{name}.{field}")
}

/// A menu's contract declaration (ADR-0041): entry ids, labels and reserved flags, its pages.
fn contract_menu(menu: &RegisteredMenu) -> Value {
    let entries: Vec<Value> = menu
        .entries
        .iter()
        .map(|entry| {
            let mut out = json!({"id": entry.id, "label": entry.label});
            if entry.reserved {
                out["reserved"] = Value::Bool(true);
            }
            out
        })
        .collect();
    let mut out = json!({ "entries": entries });
    if let Some(pages) = &menu.pages {
        out["pages"] = Value::String(pages.surface.clone());
    }
    out
}

/// Builds the bundle object (unvalidated). Member order is irrelevant: export canonicalizes.
pub(crate) fn build_bundle<H>(registry: &Registry<H>) -> Value {
    let mut schemas = Map::new();
    let mut permissions = Map::new();
    let mut slots = Map::new();
    let mut resources = Map::new();
    let mut actions = Map::new();
    let mut hooks = Map::new();
    let mut components = Map::new();
    let mut page_surfaces = Map::new();

    for (name, description) in &registry.permissions {
        permissions.insert(name.clone(), json!({ "description": description }));
    }
    for resource in &registry.resources {
        let input = schema_key("resource", &resource.name, "input");
        let output = schema_key("resource", &resource.name, "output");
        schemas.insert(input.clone(), Value::Object(resource.input.json.clone()));
        schemas.insert(output.clone(), Value::Object(resource.output.json.clone()));
        resources.insert(
            resource.name.clone(),
            json!({
                "version": resource.version,
                "description": resource.description,
                "input": input,
                "output": output,
                "permissions": resource.permissions,
            }),
        );
    }
    for action in &registry.actions {
        let input = schema_key("action", &action.name, "input");
        let output = schema_key("action", &action.name, "output");
        schemas.insert(input.clone(), Value::Object(action.input.json.clone()));
        schemas.insert(output.clone(), Value::Object(action.output.json.clone()));
        actions.insert(
            action.name.clone(),
            json!({
                "version": action.version,
                "description": action.description,
                "input": input,
                "output": output,
                "permissions": action.permissions,
            }),
        );
    }
    for hook in &registry.hooks {
        let input = schema_key("hook", &hook.name, "input");
        schemas.insert(input.clone(), Value::Object(hook.input.json.clone()));
        hooks.insert(
            hook.name.clone(),
            json!({
                "version": hook.version,
                "description": hook.description,
                "mode": "guard",
                "input": input,
                "failurePolicy": "deny",
                "deadlineMs": hook.deadline_ms,
            }),
        );
    }
    for slot in &registry.slots {
        let context = schema_key("slot", &slot.name, "context");
        schemas.insert(context.clone(), Value::Object(slot.context.json.clone()));
        let mut out = json!({
            "version": slot.version,
            "description": slot.description,
            "context": context,
            "permissions": slot.permissions,
        });
        if let Some(region) = slot.region.as_ref().filter(|r| !r.blocks.is_empty()) {
            out["region"] = json!({ "modes": ["replace"], "blocks": region.blocks });
        }
        if let Some(menu) = &slot.menu {
            out["menu"] = contract_menu(menu);
        }
        slots.insert(slot.name.clone(), out);
    }
    for component in &registry.components {
        let props = schema_key("component", &component.name, "props");
        schemas.insert(props.clone(), Value::Object(component.props.json.clone()));
        components.insert(
            component.name.clone(),
            json!({
                "version": component.version,
                "description": component.description,
                "props": props,
            }),
        );
    }
    for surface in &registry.page_surfaces {
        let context = schema_key("pageSurface", &surface.name, "context");
        schemas.insert(context.clone(), Value::Object(surface.context.json.clone()));
        page_surfaces.insert(
            surface.name.clone(),
            json!({
                "version": surface.version,
                "description": surface.description,
                "context": context,
                "permissions": surface.permissions,
            }),
        );
    }

    let mut bundle = json!({
        "protocolVersion": PROTOCOL_VERSION,
        "appId": registry.app_id,
        "environment": registry.environment,
        "schemas": schemas,
        "permissions": permissions,
        "slots": slots,
        "resources": resources,
        "actions": actions,
        "hooks": hooks,
        "components": components,
    });
    // Optional section, omitted when empty, so contracts without page surfaces keep their digest.
    if !page_surfaces.is_empty() {
        bundle["pageSurfaces"] = Value::Object(page_surfaces);
    }
    bundle
}

/// Builds, canonicalizes and validates the bundle (limits → parse → schema → semantic, exactly
/// as a receiver would).
pub(crate) fn export_bundle<H>(registry: &Registry<H>) -> Result<ExportedContract, ConfigError> {
    let bytes = canonical(&build_bundle(registry))
        .map_err(|error| ConfigError::new(format!("contract: {error}")))?;
    let bundle = parse_document(Document::ContractBundle, &bytes)
        .map_err(|error| ConfigError::new(format!("contract: {error}")))?;
    let canonical_json = String::from_utf8(bytes.clone())
        .map_err(|error| ConfigError::new(format!("contract: {error}")))?;
    Ok(ExportedContract {
        bundle,
        canonical_json,
        digest: digest_bytes(&bytes).as_str().to_owned(),
    })
}
