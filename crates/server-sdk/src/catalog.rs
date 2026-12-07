//! The Capability Catalog (ADR-0015): what this host offers to feature authoring, derived from
//! the registrations and the exported contract, plus provider metadata where it cannot be
//! inferred. It describes authority and never confers it. Byte for byte the TS SDK's catalog.

use eachform_protocol::{Document, digest_bytes, parse_document};
use serde_json::{Map, Value, json};

use crate::catalog_checks::{capability_roles, check_relationship, diagnostic, fix};
use crate::catalog_storage::storage_support;
use crate::contract::{ExportedContract, schema_key};
use crate::error::ConfigError;
use crate::json::canonical;
use crate::options::CatalogOptions;
use crate::protocol_refs::protocol_schema;
use crate::registry::{RegisteredMenu, Registry};

/// Catalog format version written by this SDK (2: with `storage`, ADR-0016).
pub const CATALOG_VERSION: u32 = 2;

/// Node types a page may not use: buttons and region layout nodes.
const NON_PAGE_NODES: [&str; 3] = ["button", "columns", "hostBlock"];

/// A validated capability catalog, its canonical JSON and digest.
#[derive(Debug, Clone, PartialEq)]
pub struct ExportedCatalog {
    /// The validated `capability-catalog` document.
    pub catalog: Value,
    /// RFC 8785 canonical JSON of `catalog`.
    pub canonical_json: String,
    /// `sha256:` digest of the canonical bytes.
    pub digest: String,
}

/// One capability before its diagnostics.
struct Entry {
    kind: &'static str,
    name: String,
    version: String,
    description: String,
    permissions: Vec<String>,
    /// Field → schema key, in insertion order.
    schemas: Vec<(&'static str, String)>,
    relationships: Vec<Value>,
    catalog: Option<CatalogOptions>,
    plannable: bool,
    label: Option<String>,
    menu: Option<Value>,
}

/// Every node type of the protocol UI tree, from the `ui-tree` schema's node definitions.
fn renderer_nodes() -> Vec<String> {
    let tree = protocol_schema("ui-tree").unwrap_or(Value::Null);
    let defs = &tree["$defs"];
    let mut types: Vec<String> = Vec::new();
    for variant in defs["node"]["oneOf"].as_array().into_iter().flatten() {
        let name = variant["$ref"]
            .as_str()
            .map_or("", |r| r.trim_start_matches("#/$defs/"));
        if let Some(kind) = defs[name]["properties"]["type"]["const"].as_str()
            && !types.iter().any(|t| t == kind)
        {
            types.push(kind.to_owned());
        }
    }
    types
}

fn allowlists(resources: &[String], actions: &[String]) -> Vec<Value> {
    let reads = resources
        .iter()
        .map(|name| json!({"type": "reads", "target": format!("resource:{name}")}));
    let triggers = actions
        .iter()
        .map(|name| json!({"type": "triggers", "target": format!("action:{name}")}));
    reads.chain(triggers).collect()
}

fn catalog_menu(menu: &RegisteredMenu) -> Value {
    let entries: Vec<Value> = menu
        .entries
        .iter()
        .map(|entry| {
            let mut out = json!({"id": entry.id, "label": entry.label, "reserved": entry.reserved});
            if let Some(roles) = entry.roles.as_ref().filter(|r| !r.is_empty()) {
                out["roles"] = json!(roles);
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

fn entries<H>(registry: &Registry<H>) -> Vec<Entry> {
    let mut entries = Vec::new();
    for slot in &registry.slots {
        let places = slot.region.iter().flat_map(|region| {
            region
                .blocks
                .iter()
                .map(|block| json!({"type": "places", "target": format!("component:{block}")}))
        });
        let mut relationships = allowlists(&slot.resources, &slot.actions);
        relationships.extend(places);
        entries.push(Entry {
            kind: "slot",
            name: slot.name.clone(),
            version: slot.version.clone(),
            description: slot.description.clone(),
            permissions: slot.permissions.clone(),
            schemas: vec![("context", schema_key("slot", &slot.name, "context"))],
            relationships,
            catalog: slot.catalog.clone(),
            plannable: slot.region.is_some()
                || slot.menu.is_some()
                || !slot.access_classes.is_empty(),
            label: slot
                .region
                .as_ref()
                .map(|r| r.label.clone())
                .or_else(|| slot.menu.as_ref().map(|m| m.label.clone())),
            menu: slot.menu.as_ref().map(catalog_menu),
        });
    }
    for surface in &registry.page_surfaces {
        entries.push(Entry {
            kind: "pageSurface",
            name: surface.name.clone(),
            version: surface.version.clone(),
            description: surface.description.clone(),
            permissions: surface.permissions.clone(),
            schemas: vec![(
                "context",
                schema_key("pageSurface", &surface.name, "context"),
            )],
            relationships: allowlists(&surface.resources, &surface.actions),
            catalog: surface.catalog.clone(),
            plannable: true,
            label: None,
            menu: None,
        });
        if let Some(navigation) = &surface.navigation {
            // Authorable exactly when its surface is, for the roles its surface admits.
            let catalog = surface
                .catalog
                .as_ref()
                .filter(|c| c.authorable == Some(true))
                .map(|c| CatalogOptions {
                    authorable: Some(true),
                    roles: c.roles.clone(),
                    ..CatalogOptions::default()
                });
            entries.push(Entry {
                kind: "navigation",
                name: surface.name.clone(),
                version: surface.version.clone(),
                description: format!(
                    "{} (placement `{}`)",
                    navigation.description, navigation.placement
                ),
                permissions: surface.permissions.clone(),
                schemas: Vec::new(),
                relationships: vec![
                    json!({"type": "opens", "target": format!("pageSurface:{}", surface.name)}),
                ],
                catalog,
                plannable: true,
                label: None,
                menu: None,
            });
        }
    }
    for resource in &registry.resources {
        entries.push(Entry {
            kind: "resource",
            name: resource.name.clone(),
            version: resource.version.clone(),
            description: resource.description.clone(),
            permissions: resource.permissions.clone(),
            schemas: vec![
                ("input", schema_key("resource", &resource.name, "input")),
                ("output", schema_key("resource", &resource.name, "output")),
            ],
            relationships: Vec::new(),
            catalog: resource.catalog.clone(),
            plannable: true,
            label: None,
            menu: None,
        });
    }
    for action in &registry.actions {
        entries.push(Entry {
            kind: "action",
            name: action.name.clone(),
            version: action.version.clone(),
            description: action.description.clone(),
            permissions: action.permissions.clone(),
            schemas: vec![
                ("input", schema_key("action", &action.name, "input")),
                ("output", schema_key("action", &action.name, "output")),
            ],
            relationships: Vec::new(),
            catalog: action.catalog.clone(),
            plannable: true,
            label: None,
            menu: None,
        });
    }
    for hook in &registry.hooks {
        entries.push(Entry {
            kind: "hook",
            name: hook.name.clone(),
            version: hook.version.clone(),
            description: hook.description.clone(),
            permissions: Vec::new(),
            schemas: vec![("input", schema_key("hook", &hook.name, "input"))],
            relationships: Vec::new(),
            catalog: hook.catalog.clone(),
            plannable: true,
            label: None,
            menu: None,
        });
    }
    for component in &registry.components {
        entries.push(Entry {
            kind: "component",
            name: component.name.clone(),
            version: component.version.clone(),
            description: component.description.clone(),
            permissions: Vec::new(),
            schemas: vec![("props", schema_key("component", &component.name, "props"))],
            relationships: Vec::new(),
            catalog: component.catalog.clone(),
            plannable: false,
            label: component.label.clone(),
            menu: None,
        });
    }
    entries
}

/// The capability object of `entry`, with its diagnostics appended.
fn capability<H>(
    entry: &Entry,
    registry: &Registry<H>,
    ids: &[String],
    contract_schemas: &Map<String, Value>,
    diagnostics: &mut Vec<Value>,
) -> Value {
    let id = format!("{}:{}", entry.kind, entry.name);
    let (kind, name) = (entry.kind, entry.name.as_str());
    let mut relationships = entry.relationships.clone();
    let provided = entry.catalog.as_ref().map(|c| c.relationships.as_slice());
    for relationship in provided.unwrap_or_default() {
        match check_relationship(relationship, &entry.schemas, ids, contract_schemas) {
            Ok(checked) => relationships.push(checked),
            Err(why) => diagnostics.push(diagnostic(
                "catalog.relationship_invalid",
                "warning",
                &id,
                format!("relationship to {} is left out: {why}", relationship.entity),
                fix(kind, name, "point catalog.relationships[].field at a property and target at a registered capability"),
            )),
        }
    }
    let opted_in = entry.catalog.as_ref().and_then(|c| c.authorable) == Some(true);
    let mut authorable = opted_in && entry.plannable;
    if opted_in && !entry.plannable && kind == "slot" {
        diagnostics.push(diagnostic(
            "catalog.slot_not_authorable",
            "info",
            &id,
            format!("slot {name} has no access classes, so a plan's panel could not reach its own records there"),
            fix(kind, name, "add accessClasses, or drop catalog.authorable"),
        ));
    } else if opted_in && !entry.plannable {
        diagnostics.push(diagnostic(
            &format!("catalog.{kind}_not_authorable"),
            "info",
            &id,
            format!("{kind} capabilities cannot be used by feature plans in catalog version {CATALOG_VERSION}"),
            fix(kind, name, "drop catalog.authorable until plans support this kind"),
        ));
    }
    let effect = if kind == "action" {
        entry
            .catalog
            .as_ref()
            .and_then(|c| c.effect.as_ref())
            .map(|d| json!({"description": d, "idempotency": "key", "transactional": false}))
    } else {
        None
    };
    if authorable && kind == "action" && effect.is_none() {
        authorable = false;
        diagnostics.push(diagnostic(
            "catalog.effect_unknown",
            "warning",
            &id,
            format!(
                "action {name} does not say what it changes, so a plan cannot use it as a step"
            ),
            fix(
                kind,
                name,
                "describe its effect in catalog.effect.description",
            ),
        ));
    }
    // A menu profile reads nothing, so a menu needs no permission (ADR-0041). A slot's or page
    // surface's own permissions may be empty: what a panel or page reads or calls carries its
    // own, and an installer sees those on the resources and actions it is granted.
    let needs_permissions = kind == "resource" || kind == "action";
    if authorable && needs_permissions && entry.permissions.is_empty() {
        authorable = false;
        diagnostics.push(diagnostic(
            "catalog.permissions_unknown",
            "warning",
            &id,
            format!("{kind} {name} declares no permissions, so an installer cannot see what granting it means"),
            fix(kind, name, "list the permissions that guard it in permissions"),
        ));
    }
    // Schemas are plain JSON Schema here (no conversion), so `catalog.meaning_unknown` never
    // applies.
    if !opted_in && entry.plannable && kind != "navigation" && kind != "slot" {
        diagnostics.push(diagnostic(
            "catalog.not_opted_in",
            "info",
            &id,
            format!("{kind} {name} is not offered to feature authoring"),
            fix(
                kind,
                name,
                "add catalog: { authorable: true } once its permissions and meaning are reviewed",
            ),
        ));
    }
    let roles = capability_roles(
        &id,
        entry.catalog.as_ref().and_then(|c| c.roles.as_ref()),
        &registry.roles,
        diagnostics,
    );
    let schemas: Map<String, Value> = entry
        .schemas
        .iter()
        .map(|(field, key)| ((*field).to_owned(), json!(key)))
        .collect();
    let mut out = json!({
        "kind": kind,
        "name": name,
        "version": entry.version,
        "description": entry.description,
        "authorable": authorable,
        "permissions": entry.permissions,
        "schemas": schemas,
        "relationships": relationships,
    });
    if let Some(meaning) = entry.catalog.as_ref().and_then(|c| c.meaning.as_ref()) {
        out["meaning"] = json!(meaning);
    }
    if let Some(effect) = effect {
        out["effect"] = effect;
    }
    if let Some(roles) = roles {
        out["roles"] = json!(roles);
    }
    if let Some(label) = &entry.label {
        out["label"] = json!(label);
    }
    if let Some(menu) = &entry.menu {
        out["menu"] = menu.clone();
    }
    out
}

/// Builds and validates the catalog for `contract` (the export of the same registry). Provider
/// metadata problems become diagnostics, never errors.
pub(crate) fn export_catalog<H>(
    registry: &Registry<H>,
    contract: &ExportedContract,
) -> Result<ExportedCatalog, ConfigError> {
    let entries = entries(registry);
    let ids: Vec<String> = entries
        .iter()
        .map(|e| format!("{}:{}", e.kind, e.name))
        .collect();
    let empty = Map::new();
    let contract_schemas = contract.bundle["schemas"].as_object().unwrap_or(&empty);
    let mut schemas = Map::new();
    let mut capabilities = Map::new();
    let mut diagnostics = Vec::new();
    for entry in &entries {
        for (_, key) in &entry.schemas {
            if let Some(schema) = contract_schemas.get(key) {
                schemas.insert(key.clone(), schema.clone());
            }
        }
        let id = format!("{}:{}", entry.kind, entry.name);
        let value = capability(entry, registry, &ids, contract_schemas, &mut diagnostics);
        capabilities.insert(id, value);
    }
    let nodes = renderer_nodes();
    let page_nodes: Vec<&String> = nodes
        .iter()
        .filter(|node| !NON_PAGE_NODES.contains(&node.as_str()))
        .collect();
    let mut catalog = json!({
        "catalogVersion": CATALOG_VERSION,
        "appId": contract.bundle["appId"],
        "environment": contract.bundle["environment"],
        "contract": contract.digest,
        "capabilities": capabilities,
        "schemas": schemas,
        "renderer": {"uiTree": 1, "nodes": nodes, "pageNodes": page_nodes},
        "storage": storage_support(registry),
        "diagnostics": diagnostics,
    });
    if !registry.roles.is_empty() {
        let mut names: Vec<&(String, String)> = registry.roles.iter().collect();
        names.sort_by(|a, b| a.0.cmp(&b.0));
        let roles: Map<String, Value> = names
            .into_iter()
            .map(|(name, description)| (name.clone(), json!({ "description": description })))
            .collect();
        catalog["roles"] = Value::Object(roles);
    }
    let bytes = canonical(&catalog).map_err(|e| ConfigError::new(format!("catalog: {e}")))?;
    let parsed = parse_document(Document::CapabilityCatalog, &bytes)
        .map_err(|e| ConfigError::new(format!("catalog: {e}")))?;
    let canonical_json =
        String::from_utf8(bytes.clone()).map_err(|e| ConfigError::new(format!("catalog: {e}")))?;
    Ok(ExportedCatalog {
        catalog: parsed,
        canonical_json,
        digest: digest_bytes(&bytes).as_str().to_owned(),
    })
}
