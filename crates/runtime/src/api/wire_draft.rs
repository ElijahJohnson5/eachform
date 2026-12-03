//! **Draft** wire types for the Phase 1 documents that are not canonical yet.
//!
//! Mirrors `docs/plans/phase1-shared-contracts.md` (§1 slot request/resolution and health, §2
//! local installation config, §3 UI tree). P1-P is making these canonical in `protocol/` and
//! `crates/protocol` in parallel; when that lands, replace this module with the protocol types and
//! `adaptive_protocol::decode`, and delete the hand-written checks below. Everything that depends
//! on the draft shapes goes through this module so the swap touches one file:
//!
//! | Here                                         | Expected canonical replacement                   |
//! | -------------------------------------------- | ------------------------------------------------ |
//! | [`SlotRequest`] + [`decode_slot_request`]    | `slot-request` document + `decode`               |
//! | [`SlotResolution`], [`Panel`], [`ResourceCall`] | `slot-resolution` document                    |
//! | [`RuntimeHealth`]                            | `runtime-health` document                        |
//! | [`LocalConfig`] + [`decode_local_config`]    | `local-installation-config` document + `decode`  |
//! | [`UiTree`] + [`decode_ui_tree`]              | `ui-tree` document + `decode` (+ semantic checks) |
//!
//! Every decoder here runs the protocol's own `limits` and strict `parse` stages first (no
//! duplicate members, I-JSON), then checks the draft shape by hand, rejecting unknown fields.

use std::collections::{BTreeMap, BTreeSet};

use adaptive_protocol::{
    Document, HostContext, Limits, MAX_SAFE_INTEGER, PROTOCOL_VERSION, check_limits,
    normalize_integers, parse_strict, validate_value,
};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value, json};

// Limits below follow P1-P's canonical `protocol/documents.json` and schemas
// (`wp/p1p-protocol`).

/// Byte and depth limits of a `slot-request` (64 KiB, depth 32).
pub const SLOT_REQUEST_LIMITS: Limits = Document::GuardEnvelope.limits();
/// Byte and depth limits of `adaptive.local.json` (256 KiB, depth 8).
pub const LOCAL_CONFIG_LIMITS: Limits = Limits {
    max_bytes: 256 * 1024,
    max_depth: 8,
};
/// Largest serialized UI tree, raw and canonical (16 KiB).
pub const UI_TREE_MAX_BYTES: usize = 16 * 1024;
/// Most nodes in one UI tree.
pub const UI_TREE_MAX_NODES: usize = 200;
/// Deepest node nesting in one UI tree, the root being depth 1.
pub const UI_TREE_MAX_DEPTH: usize = 12;
/// Deepest condition nesting (a `test` is depth 1).
pub const UI_CONDITION_MAX_DEPTH: usize = 4;
/// Longest string literal in a UI tree, in code points (the `message` rule).
pub const UI_STRING_MAX_CHARS: usize = 500;
/// Most `data` entries in one UI tree.
pub const UI_TREE_MAX_DATA: usize = 8;
/// Most fields in one data input.
pub const UI_INPUT_MAX_FIELDS: usize = 32;
/// Most children of a `stack` and items of a `keyValue`.
pub const UI_MAX_CHILDREN: usize = 50;
/// Most operands of `all` / `any`.
pub const UI_MAX_OPERANDS: usize = 16;
/// Most panels in one `slot-resolution`.
pub const MAX_PANELS: usize = 16;
/// Pre-parse limits of a UI tree file (16 KiB, depth 32).
const UI_TREE_LIMITS: Limits = Limits {
    max_bytes: UI_TREE_MAX_BYTES,
    max_depth: 32,
};

// ---------------------------------------------------------------------------
// §1 slot-request / slot-resolution / health
// ---------------------------------------------------------------------------

/// `POST /v1/resolve-slot` request body (draft `slot-request`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SlotRequest {
    /// Protocol major version (1).
    pub protocol: u32,
    /// Slot name, e.g. `job.details.sidebar`.
    pub slot: String,
    /// Slot contract version the host renders, e.g. `1.0.0`.
    pub slot_version: String,
    /// Trusted context, same shape and rules as the guard envelope's.
    pub context: HostContext,
    /// Slot context hint; validated against the slot's `context` schema.
    pub slot_context: Map<String, Value>,
}

/// Validates a `slot-request` body: protocol limits and strict parse, the draft shape, and the
/// `context` rules of the canonical `guard-envelope` schema (reused so both documents agree).
///
/// # Errors
///
/// A description of the first problem. Never includes request values.
pub fn decode_slot_request(bytes: &[u8]) -> Result<SlotRequest, String> {
    check_limits(bytes, SLOT_REQUEST_LIMITS).map_err(|e| e.to_string())?;
    let mut value = parse_strict(bytes).map_err(|e| e.to_string())?;
    normalize_integers(&mut value);
    let request: SlotRequest =
        serde_json::from_value(value).map_err(|e| format!("slot-request: {e}"))?;
    if request.protocol != PROTOCOL_VERSION {
        return Err(format!("unsupported protocol {}", request.protocol));
    }
    if !is_primitive_name(&request.slot) {
        return Err("slot is not a primitive name".into());
    }
    if !is_semver(&request.slot_version) {
        return Err("slotVersion is not a semver".into());
    }
    // The context has no document of its own yet: validate it as a guard envelope's context.
    let probe = json!({
        "protocol": PROTOCOL_VERSION,
        "hook": request.slot,
        "hookVersion": request.slot_version,
        "context": request.context,
        "input": {},
    });
    validate_value(Document::GuardEnvelope, &probe).map_err(|e| format!("context: {e}"))?;
    Ok(request)
}

/// `POST /v1/resolve-slot` response body (draft `slot-resolution`).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SlotResolution {
    /// Pinned installation generation.
    pub generation: u64,
    /// The request's trace id.
    pub trace_id: String,
    /// Panels to render, in feature-id order; `[]` when none is installed.
    pub panels: Vec<Panel>,
}

/// One feature's panel for a slot.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Panel {
    /// Feature id.
    pub feature: String,
    /// Panel id: the UI tree file's name without extension (the draft does not say where it
    /// comes from).
    pub panel_id: String,
    /// The `ui-tree` document, unchanged.
    pub tree: Value,
    /// Resource calls the host must resolve, with `slot.*` bindings substituted.
    pub data: BTreeMap<String, ResourceCall>,
}

/// One resource call: a resource name and its input.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ResourceCall {
    /// Contract resource name, e.g. `jobs.get`.
    pub resource: String,
    /// Input; in a UI tree it may hold `{"bind": "slot.<field>"}` templates.
    pub input: Value,
}

/// `installationState` of [`RuntimeHealth`].
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum InstallationStateName {
    /// Installations are fully loaded and verified.
    Known,
    /// No verified installation state: guards answer 503.
    Unknown,
}

/// `GET /v1/health` response body (draft `runtime-health`). Non-sensitive only.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RuntimeHealth {
    /// Always `ok` while the process serves requests.
    pub status: String,
    /// Protocol major version.
    pub protocol: u32,
    /// Whether installations are known.
    pub installation_state: InstallationStateName,
    /// Active generation; present exactly when the state is known.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub generation: Option<u64>,
    /// Runtime crate version.
    pub runtime_version: String,
}

// ---------------------------------------------------------------------------
// §2 local installation config
// ---------------------------------------------------------------------------

/// `adaptive.local.json` (draft `local-installation-config`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct LocalConfig {
    /// Protocol major version (1).
    pub protocol: u32,
    /// Application id the runtime serves.
    pub app_id: String,
    /// Environment the runtime serves.
    pub environment: String,
    /// Installation generation stamped on every outcome (0 to 2^53 - 1).
    pub generation: u64,
    /// Contract bundle file, relative to the config file's directory.
    pub contract: String,
    /// Feature bundles by feature id.
    pub features: BTreeMap<String, FeatureSource>,
    /// Installations; tenants not listed have no features (a known state).
    pub installations: Vec<InstallationEntry>,
}

/// Where a feature bundle lives.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct FeatureSource {
    /// Bundle directory (holding `manifest.json`), relative to the config file's directory.
    pub bundle: String,
}

/// One feature installed for one tenant.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct InstallationEntry {
    /// External tenant id.
    pub tenant_id: String,
    /// Installed feature id (a key of [`LocalConfig::features`]).
    pub feature: String,
    /// Granted permissions; a subset of the manifest's and the contract's permissions.
    pub grants: Vec<String>,
}

/// Most features in one local config.
pub const MAX_FEATURES: usize = 64;
/// Most installations in one local config.
pub const MAX_INSTALLATIONS: usize = 1024;
/// Most grants in one installation.
pub const MAX_GRANTS: usize = 64;
/// Longest config-relative path.
pub const MAX_RELATIVE_PATH_BYTES: usize = 256;

/// Validates `adaptive.local.json`: protocol limits and strict parse, the canonical shape, name
/// patterns, bounds, and path syntax. Cross-references to other files (contract, manifests,
/// grants) are checked by the loader.
///
/// # Errors
///
/// A description of the first problem.
pub fn decode_local_config(bytes: &[u8]) -> Result<LocalConfig, String> {
    check_limits(bytes, LOCAL_CONFIG_LIMITS).map_err(|e| e.to_string())?;
    let mut value = parse_strict(bytes).map_err(|e| e.to_string())?;
    normalize_integers(&mut value);
    let config: LocalConfig = serde_json::from_value(value).map_err(|e| e.to_string())?;
    if config.protocol != PROTOCOL_VERSION {
        return Err(format!("unsupported protocol {}", config.protocol));
    }
    if !is_opaque_id(&config.app_id) {
        return Err("appId is not a valid id".into());
    }
    if !is_environment_name(&config.environment) {
        return Err("environment is not a valid environment name".into());
    }
    if config.generation > MAX_SAFE_INTEGER {
        return Err("generation must be at most 2^53 - 1".into());
    }
    check_relative_path(&config.contract).map_err(|e| format!("contract: {e}"))?;
    if config.features.len() > MAX_FEATURES {
        return Err(format!("more than {MAX_FEATURES} features"));
    }
    for (id, source) in &config.features {
        if !is_feature_id(id) {
            return Err(format!("features: `{id}` is not a feature id"));
        }
        check_relative_path(&source.bundle).map_err(|e| format!("features.{id}.bundle: {e}"))?;
    }
    if config.installations.len() > MAX_INSTALLATIONS {
        return Err(format!("more than {MAX_INSTALLATIONS} installations"));
    }
    let mut seen = BTreeSet::new();
    for (index, entry) in config.installations.iter().enumerate() {
        let at = format!("installations[{index}]");
        if !is_opaque_id(&entry.tenant_id) {
            return Err(format!("{at}.tenantId is not a valid id"));
        }
        if !config.features.contains_key(&entry.feature) {
            return Err(format!(
                "{at}.feature `{}` is not configured",
                entry.feature
            ));
        }
        if !seen.insert((&entry.tenant_id, &entry.feature)) {
            return Err(format!("{at}: feature installed twice for the tenant"));
        }
        if entry.grants.len() > MAX_GRANTS {
            return Err(format!("{at}.grants: more than {MAX_GRANTS}"));
        }
        let mut grants = BTreeSet::new();
        for grant in &entry.grants {
            if !is_primitive_name(grant) {
                return Err(format!("{at}.grants: `{grant}` is not a permission name"));
            }
            if !grants.insert(grant) {
                return Err(format!("{at}.grants: `{grant}` listed twice"));
            }
        }
    }
    Ok(config)
}

/// Checks a config-relative path against the canonical `relativePath` pattern
/// `^[A-Za-z0-9_-]+(\.[A-Za-z0-9_-]+)*(/[A-Za-z0-9_-]+(\.[A-Za-z0-9_-]+)*)*$` (at most 256 bytes):
/// segments are `[A-Za-z0-9_-]` runs joined by single dots, so `.`, `..`, hidden files, absolute
/// paths, backslashes and empty segments are impossible. Symlinks are checked when the loader
/// resolves the path.
///
/// # Errors
///
/// Why the path is refused.
pub fn check_relative_path(path: &str) -> Result<(), String> {
    if path.is_empty() || path.len() > MAX_RELATIVE_PATH_BYTES {
        return Err(format!("path must be 1-{MAX_RELATIVE_PATH_BYTES} bytes"));
    }
    if path.starts_with('/') {
        return Err("absolute paths are not allowed".into());
    }
    let run = |text: &str| {
        !text.is_empty()
            && text
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
    };
    for segment in path.split('/') {
        if segment == ".." {
            return Err("`..` is not allowed".into());
        }
        if !segment.split('.').all(run) {
            return Err(
                "segments must be [A-Za-z0-9_-] runs joined by single dots (no `.`, hidden files, \
                 empty segments or backslashes)"
                    .into(),
            );
        }
    }
    Ok(())
}

// ---------------------------------------------------------------------------
// §3 UI tree
// ---------------------------------------------------------------------------

/// A validated `ui-tree` document.
#[derive(Debug, Clone, PartialEq)]
pub struct UiTree {
    /// The whole document, as parsed.
    pub document: Value,
    /// Its `data` section: resource calls with `slot.*` templates.
    pub data: BTreeMap<String, ResourceCall>,
}

/// Validates a UI tree file against the draft subset: node types and fields, expressions,
/// conditions (at most 4 deep), bind paths, at most 200 nodes, depth 12 and 16 KiB. `data`
/// inputs may only bind `slot.*` paths (data is not resolved yet), and `data.*` bindings in nodes
/// must name a declared data entry.
///
/// # Errors
///
/// A description of the first problem.
pub fn decode_ui_tree(bytes: &[u8]) -> Result<UiTree, String> {
    check_limits(bytes, UI_TREE_LIMITS).map_err(|e| e.to_string())?;
    let document = parse_strict(bytes).map_err(|e| e.to_string())?;
    let canonical_len = adaptive_protocol::canonical_json(&document)
        .map_err(|e| e.to_string())?
        .len();
    if canonical_len > UI_TREE_MAX_BYTES {
        return Err(format!(
            "canonical form is {canonical_len} bytes, limit is {UI_TREE_MAX_BYTES}"
        ));
    }
    let top = fields(&document, "ui-tree", &["protocol", "data", "root"], &[])?;
    if top.get("protocol").and_then(Value::as_u64) != Some(u64::from(PROTOCOL_VERSION)) {
        return Err("protocol must be 1".into());
    }
    let section = top
        .get("data")
        .and_then(Value::as_object)
        .ok_or("data must be an object")?;
    if section.len() > UI_TREE_MAX_DATA {
        return Err(format!("more than {UI_TREE_MAX_DATA} data entries"));
    }
    let mut data = BTreeMap::new();
    for (key, call) in section {
        if !is_data_key(key) {
            return Err(format!("data key `{key}` is not lowerCamelCase"));
        }
        let at = format!("data.{key}");
        let call_fields = fields(call, &at, &["resource", "input"], &[])?;
        let resource = call_fields
            .get("resource")
            .and_then(Value::as_str)
            .filter(|name| is_primitive_name(name))
            .ok_or_else(|| format!("{at}.resource is not a resource name"))?;
        let input = call_fields
            .get("input")
            .and_then(Value::as_object)
            .ok_or_else(|| format!("{at}.input must be an object"))?;
        check_input(input, &at)?;
        data.insert(
            key.clone(),
            ResourceCall {
                resource: resource.to_owned(),
                input: Value::Object(input.clone()),
            },
        );
    }
    let mut checker = TreeChecker {
        data_keys: data.keys().cloned().collect(),
        nodes: 0,
    };
    checker.node(top.get("root").unwrap_or(&Value::Null), 1)?;
    Ok(UiTree { document, data })
}

/// Substitutes `{"bind": "slot.<field>[.<field>...]"}` templates from `slot_context`. A missing
/// value is `null`.
#[must_use]
pub fn substitute_slot_bindings(template: &Value, slot_context: &Map<String, Value>) -> Value {
    match template {
        Value::Object(members) => match bind_path(members) {
            Some(path) => {
                let mut segments = path.split('.').skip(1);
                let mut current = segments.next().and_then(|key| slot_context.get(key));
                for key in segments {
                    current = current.and_then(|value| value.get(key));
                }
                current.cloned().unwrap_or(Value::Null)
            }
            None => Value::Object(
                members
                    .iter()
                    .map(|(k, v)| (k.clone(), substitute_slot_bindings(v, slot_context)))
                    .collect(),
            ),
        },
        Value::Array(items) => Value::Array(
            items
                .iter()
                .map(|item| substitute_slot_bindings(item, slot_context))
                .collect(),
        ),
        other => other.clone(),
    }
}

/// `Some(path)` if `members` is exactly `{"bind": "<string>"}`.
fn bind_path(members: &Map<String, Value>) -> Option<&str> {
    match (members.len(), members.get("bind")) {
        (1, Some(Value::String(path))) => Some(path),
        _ => None,
    }
}

/// A data input: at most 32 fields named `^[A-Za-z][A-Za-z0-9_]*$` (≤ 64), each a literal
/// (message-rule string, number, boolean, null) or exactly `{"bind": "slot.*"}`.
fn check_input(input: &Map<String, Value>, at: &str) -> Result<(), String> {
    if input.len() > UI_INPUT_MAX_FIELDS {
        return Err(format!(
            "{at}.input: more than {UI_INPUT_MAX_FIELDS} fields"
        ));
    }
    for (field, value) in input {
        let mut chars = field.chars();
        let named = field.len() <= 64
            && chars.next().is_some_and(|c| c.is_ascii_alphabetic())
            && chars.all(|c| c.is_ascii_alphanumeric() || c == '_');
        if !named {
            return Err(format!("{at}.input: `{field}` is not a field name"));
        }
        let ok = match value {
            Value::String(text) => is_ui_text(text),
            Value::Number(_) | Value::Bool(_) | Value::Null => true,
            Value::Object(members) => bind_path(members)
                .is_some_and(|path| path.starts_with("slot.") && is_bind_path(path)),
            Value::Array(_) => false,
        };
        if !ok {
            return Err(format!(
                "{at}.input.{field}: must be a literal or {{\"bind\": \"slot.*\"}}"
            ));
        }
    }
    Ok(())
}

struct TreeChecker {
    data_keys: BTreeSet<String>,
    nodes: usize,
}

impl TreeChecker {
    fn node(&mut self, node: &Value, depth: usize) -> Result<(), String> {
        if depth > UI_TREE_MAX_DEPTH {
            return Err(format!("nodes nest deeper than {UI_TREE_MAX_DEPTH}"));
        }
        self.nodes += 1;
        if self.nodes > UI_TREE_MAX_NODES {
            return Err(format!("more than {UI_TREE_MAX_NODES} nodes"));
        }
        let kind = node
            .get("type")
            .and_then(Value::as_str)
            .ok_or("node without a string `type`")?;
        let at = format!("{kind} node");
        match kind {
            "stack" => {
                let f = fields(node, &at, &["type", "children"], &["gap"])?;
                enum_field(f, "gap", &["sm", "md", "lg"], &at)?;
                let children = f
                    .get("children")
                    .and_then(Value::as_array)
                    .filter(|children| children.len() <= UI_MAX_CHILDREN)
                    .ok_or("stack.children must be an array of at most 50 nodes")?;
                children.iter().try_for_each(|c| self.node(c, depth + 1))
            }
            "text" | "badge" => {
                let tones: &[&str] = if kind == "text" {
                    &["default", "muted", "strong"]
                } else {
                    &["neutral", "success", "warning", "danger"]
                };
                let f = fields(node, &at, &["type", "value"], &["tone"])?;
                enum_field(f, "tone", tones, &at)?;
                self.expression(f.get("value"), &at)
            }
            "alert" => {
                let f = fields(node, &at, &["type", "tone", "body"], &["title"])?;
                if f.get("tone").is_none() {
                    return Err("alert.tone is required".into());
                }
                enum_field(f, "tone", &["info", "success", "warning", "danger"], &at)?;
                plain_text(f.get("body"), "alert.body")?;
                match f.get("title") {
                    Some(title) => plain_text(Some(title), "alert.title"),
                    None => Ok(()),
                }
            }
            "keyValue" => {
                let f = fields(node, &at, &["type", "items"], &[])?;
                let items = f
                    .get("items")
                    .and_then(Value::as_array)
                    .filter(|items| items.len() <= UI_MAX_CHILDREN)
                    .ok_or("keyValue.items must be an array of at most 50 items")?;
                for item in items {
                    let item = fields(item, "keyValue item", &["label", "value"], &[])?;
                    plain_text(item.get("label"), "keyValue label")?;
                    self.expression(item.get("value"), &at)?;
                }
                Ok(())
            }
            "when" => {
                let f = fields(node, &at, &["type", "test", "then"], &["else"])?;
                self.condition(f.get("test"), 1)?;
                self.node(f.get("then").unwrap_or(&Value::Null), depth + 1)?;
                match f.get("else") {
                    Some(other) => self.node(other, depth + 1),
                    None => Ok(()),
                }
            }
            other => Err(format!("unknown node type `{other}`")),
        }
    }

    fn expression(&self, value: Option<&Value>, at: &str) -> Result<(), String> {
        match value {
            Some(Value::String(text)) if is_ui_text(text) => Ok(()),
            Some(Value::String(_)) => Err(format!("{at}: invalid string literal")),
            Some(Value::Number(_) | Value::Bool(_) | Value::Null) => Ok(()),
            Some(Value::Object(members)) => match bind_path(members) {
                Some(path) if is_bind_path(path) => self.bound(path, at),
                _ => Err(format!(
                    "{at}: an object expression must be {{\"bind\": path}}"
                )),
            },
            Some(Value::Array(_)) | None => Err(format!("{at}: missing or invalid expression")),
        }
    }

    fn bound(&self, path: &str, at: &str) -> Result<(), String> {
        let mut segments = path.split('.');
        if segments.next() == Some("data") {
            let key = segments.next().unwrap_or_default();
            if !self.data_keys.contains(key) {
                return Err(format!("{at}: binds undeclared data entry `{key}`"));
            }
        }
        Ok(())
    }

    fn condition(&self, value: Option<&Value>, depth: usize) -> Result<(), String> {
        if depth > UI_CONDITION_MAX_DEPTH {
            return Err(format!(
                "conditions nest deeper than {UI_CONDITION_MAX_DEPTH}"
            ));
        }
        let members = value
            .and_then(Value::as_object)
            .filter(|m| m.len() == 1)
            .ok_or("a condition is an object with exactly one operator")?;
        let (op, operand) = members.iter().next().ok_or("empty condition")?;
        let at = format!("condition `{op}`");
        match op.as_str() {
            "eq" | "ne" | "gt" | "lt" => {
                let pair = operand
                    .as_array()
                    .filter(|items| items.len() == 2)
                    .ok_or_else(|| format!("{at} takes two operands"))?;
                self.expression(pair.first(), &at)?;
                if matches!(op.as_str(), "gt" | "lt") {
                    if !pair.get(1).is_some_and(Value::is_number) {
                        return Err(format!("{at}: the second operand must be a number"));
                    }
                    Ok(())
                } else {
                    self.expression(pair.get(1), &at)
                }
            }
            "truthy" => self.expression(Some(operand), &at),
            "not" => self.condition(Some(operand), depth + 1),
            "all" | "any" => {
                let items = operand
                    .as_array()
                    .filter(|items| (1..=UI_MAX_OPERANDS).contains(&items.len()))
                    .ok_or_else(|| format!("{at} takes 1-{UI_MAX_OPERANDS} conditions"))?;
                items
                    .iter()
                    .try_for_each(|item| self.condition(Some(item), depth + 1))
            }
            other => Err(format!("unknown condition operator `{other}`")),
        }
    }
}

/// A plain string under the `message` rules (alert body/title, keyValue label): no bindings.
fn plain_text(value: Option<&Value>, at: &str) -> Result<(), String> {
    match value {
        Some(Value::String(text)) if is_ui_text(text) => Ok(()),
        _ => Err(format!(
            "{at} must be a plain string (at most 500 code points)"
        )),
    }
}

/// The node's members, if it is an object with all `required` and only `required` + `optional`
/// members.
fn fields<'a>(
    value: &'a Value,
    at: &str,
    required: &[&str],
    optional: &[&str],
) -> Result<&'a Map<String, Value>, String> {
    let members = value
        .as_object()
        .ok_or_else(|| format!("{at} must be an object"))?;
    if let Some(missing) = required.iter().find(|key| !members.contains_key(**key)) {
        return Err(format!("{at}: missing `{missing}`"));
    }
    if let Some(extra) = members
        .keys()
        .find(|key| !required.contains(&key.as_str()) && !optional.contains(&key.as_str()))
    {
        return Err(format!("{at}: unknown member `{extra}`"));
    }
    Ok(members)
}

fn enum_field(
    members: &Map<String, Value>,
    key: &str,
    allowed: &[&str],
    at: &str,
) -> Result<(), String> {
    match members.get(key) {
        None => Ok(()),
        Some(Value::String(value)) if allowed.contains(&value.as_str()) => Ok(()),
        Some(_) => Err(format!("{at}: `{key}` must be one of {allowed:?}")),
    }
}

// ---------------------------------------------------------------------------
// Name patterns (protocol/schemas/common.schema.json), checked by hand
// ---------------------------------------------------------------------------

/// `^(data|slot)(\.[A-Za-z][A-Za-z0-9]*){1,6}$`
#[must_use]
pub fn is_bind_path(path: &str) -> bool {
    let mut segments = path.split('.');
    matches!(segments.next(), Some("data" | "slot")) && {
        let rest: Vec<&str> = segments.collect();
        (1..=6).contains(&rest.len()) && rest.iter().all(|s| is_identifier(s))
    }
}

/// `^[A-Za-z][A-Za-z0-9]*$`, at most 64 characters.
fn is_identifier(text: &str) -> bool {
    let mut chars = text.chars();
    text.len() <= 64
        && chars.next().is_some_and(|c| c.is_ascii_alphabetic())
        && chars.all(|c| c.is_ascii_alphanumeric())
}

/// Data keys: `^[a-z][A-Za-z0-9]*$`, at most 64 characters.
fn is_data_key(key: &str) -> bool {
    key.starts_with(|c: char| c.is_ascii_lowercase()) && is_identifier(key)
}

/// Panel ids: kebab-case like feature ids (`^[a-z][a-z0-9]*(-[a-z0-9]+)*$`, ≤ 64).
#[must_use]
pub fn is_panel_id(id: &str) -> bool {
    is_feature_id(id)
}

/// Primitive and permission names: `^[a-z][a-z0-9]*(\.[a-z][A-Za-z0-9]*){1,7}$`, ≤ 128.
#[must_use]
pub fn is_primitive_name(name: &str) -> bool {
    let segments: Vec<&str> = name.split('.').collect();
    let first_ok = segments.first().is_some_and(|s| {
        let mut chars = s.chars();
        chars.next().is_some_and(|c| c.is_ascii_lowercase())
            && chars.all(|c| c.is_ascii_lowercase() || c.is_ascii_digit())
    });
    let rest_ok = segments.iter().skip(1).all(|s| {
        let mut chars = s.chars();
        chars.next().is_some_and(|c| c.is_ascii_lowercase())
            && chars.all(|c| c.is_ascii_alphanumeric())
    });
    name.len() <= 128 && (2..=8).contains(&segments.len()) && first_ok && rest_ok
}

/// Feature ids: `^[a-z][a-z0-9]*(-[a-z0-9]+)*$`, ≤ 64.
#[must_use]
pub fn is_feature_id(id: &str) -> bool {
    let segments: Vec<&str> = id.split('-').collect();
    id.len() <= 64
        && segments
            .first()
            .is_some_and(|s| s.starts_with(|c: char| c.is_ascii_lowercase()))
        && segments.iter().all(|s| {
            !s.is_empty()
                && s.chars()
                    .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit())
        })
}

/// Opaque ids: `^[A-Za-z0-9][A-Za-z0-9._:@|/+=-]*$`, 1-128.
#[must_use]
pub fn is_opaque_id(id: &str) -> bool {
    let mut chars = id.chars();
    id.len() <= 128
        && chars.next().is_some_and(|c| c.is_ascii_alphanumeric())
        && chars.all(|c| c.is_ascii_alphanumeric() || "._:@|/+=-".contains(c))
}

/// Environment names: `^[a-z][a-z0-9-]*$`, ≤ 32.
#[must_use]
pub fn is_environment_name(name: &str) -> bool {
    let mut chars = name.chars();
    name.len() <= 32
        && chars.next().is_some_and(|c| c.is_ascii_lowercase())
        && chars.all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '-')
}

/// SemVer 2.0.0 without build metadata (numeric parts ≤ 9 digits).
#[must_use]
pub fn is_semver(version: &str) -> bool {
    crate::installations::semver::Version::parse(version).is_some()
}

/// A string literal under the protocol `message` rules: ≤ 500 code points, no control, bidi
/// control, separator or invisible format characters.
#[must_use]
pub fn is_ui_text(text: &str) -> bool {
    text.chars().count() <= UI_STRING_MAX_CHARS
        && !text.chars().any(|c| {
            matches!(c,
                '\u{0}'..='\u{1f}'
                | '\u{7f}'..='\u{9f}'
                | '\u{200b}'
                | '\u{2028}'..='\u{202e}'
                | '\u{2060}'..='\u{206f}'
                | '\u{feff}'
                | '\u{fff9}'..='\u{fffb}'
                | '\u{e0000}'..='\u{e01ef}')
        })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn tree(root: &Value) -> Vec<u8> {
        serde_json::to_vec(&json!({
            "protocol": 1,
            "data": {
                "job": { "resource": "jobs.get", "input": { "jobId": { "bind": "slot.jobId" } } }
            },
            "root": root,
        }))
        .unwrap()
    }

    #[test]
    fn accepts_the_draft_example() {
        let root = json!({
            "type": "stack",
            "children": [
                { "type": "text", "value": "Installation compliance", "tone": "strong" },
                {
                    "type": "when",
                    "test": { "gt": [{ "bind": "data.job.valueCents" }, 500_000] },
                    "then": { "type": "alert", "tone": "warning", "body": "Over $5,000" }
                },
                { "type": "keyValue", "items": [{ "label": "Status", "value": { "bind": "data.job.status" } }] }
            ]
        });
        let tree = decode_ui_tree(&tree(&root)).unwrap();
        assert_eq!(tree.data["job"].resource, "jobs.get");
    }

    #[test]
    fn rejects_trees_outside_the_subset() {
        let cases = [
            json!({ "type": "html", "value": "<b>x</b>" }),
            json!({ "type": "text", "value": "x", "onClick": "y" }),
            json!({ "type": "text", "value": { "bind": "data.other.x" } }),
            json!({ "type": "text", "value": { "bind": "window.location" } }),
            json!({ "type": "text", "value": "a\u{202e}b" }),
            json!({ "type": "badge", "value": "x", "tone": "pink" }),
            json!({ "type": "alert", "body": "x" }),
            json!({ "type": "when", "test": { "not": { "not": { "not": { "not": { "truthy": true } } } } }, "then": { "type": "text", "value": "x" } }),
            json!({ "type": "when", "test": { "gt": [1, "2"] }, "then": { "type": "text", "value": "x" } }),
            json!({ "type": "alert", "tone": "info", "body": { "bind": "data.job.status" } }),
            json!({ "type": "keyValue", "items": [{ "label": { "bind": "data.job.id" }, "value": 1 }] }),
            json!({ "type": "text", "value": ["x"] }),
        ];
        for root in cases {
            assert!(decode_ui_tree(&tree(&root)).is_err(), "{root}");
        }
    }

    #[test]
    fn bounds_nodes_and_depth() {
        let mut deep = json!({ "type": "text", "value": "x" });
        for _ in 0..UI_TREE_MAX_DEPTH {
            deep = json!({ "type": "stack", "children": [deep] });
        }
        assert!(decode_ui_tree(&tree(&deep)).unwrap_err().contains("deeper"));
        let many: Vec<Value> = (0..UI_TREE_MAX_NODES)
            .map(|_| json!({ "type": "text", "value": 1 }))
            .collect();
        let wide = json!({ "type": "stack", "children": many });
        assert!(decode_ui_tree(&tree(&wide)).unwrap_err().contains("nodes"));
    }

    #[test]
    fn data_is_required_and_inputs_are_literals_or_slot_bindings() {
        let with_data = |data: Value| {
            serde_json::to_vec(&json!({
                "protocol": 1,
                "data": data,
                "root": { "type": "text", "value": "x" }
            }))
            .unwrap()
        };
        assert!(decode_ui_tree(&with_data(json!({}))).is_ok());
        let missing = json!({ "protocol": 1, "root": { "type": "text", "value": "x" } });
        assert!(decode_ui_tree(&serde_json::to_vec(&missing).unwrap()).is_err());
        for input in [
            json!({ "jobId": { "bind": "data.job.id" } }),
            json!({ "jobId": { "nested": 1 } }),
            json!({ "jobId": [1] }),
            json!({ "job id": 1 }),
        ] {
            let data = json!({ "job": { "resource": "jobs.get", "input": input } });
            assert!(decode_ui_tree(&with_data(data)).is_err(), "{input}");
        }
        let upper = json!({ "Job": { "resource": "jobs.get", "input": {} } });
        assert!(decode_ui_tree(&with_data(upper)).is_err());
    }

    /// P1-P's canonical fixtures for the draft documents, once they are on this
    /// branch (or pointed at with `ADAPTIVE_PROTOCOL_FIXTURES`): every valid one decodes, every
    /// invalid one is refused.
    #[test]
    fn canonical_fixtures_when_present() {
        let root = std::env::var_os("ADAPTIVE_PROTOCOL_FIXTURES").map_or_else(
            || std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../../protocol/fixtures"),
            std::path::PathBuf::from,
        );
        type Accepts = fn(&[u8]) -> bool;
        let documents: [(&str, Accepts); 5] = [
            ("ui-tree", |bytes| decode_ui_tree(bytes).is_ok()),
            ("local-installation-config", |bytes| {
                decode_local_config(bytes).is_ok()
            }),
            ("slot-request", |bytes| decode_slot_request(bytes).is_ok()),
            // The runtime only produces these two; check that its types read the valid ones.
            ("slot-resolution", |bytes| {
                serde_json::from_slice::<SlotResolution>(bytes).is_ok()
            }),
            ("runtime-health", |bytes| {
                serde_json::from_slice::<RuntimeHealth>(bytes).is_ok()
            }),
        ];
        let mut failures = Vec::new();
        for (document, accepts) in documents {
            for (kind, expected) in [("valid", true), ("invalid", false)] {
                let produced_only = matches!(document, "slot-resolution" | "runtime-health");
                if produced_only && kind == "invalid" {
                    continue;
                }
                let Ok(entries) = std::fs::read_dir(root.join(kind).join(document)) else {
                    continue;
                };
                for entry in entries {
                    let path = entry.unwrap().path();
                    let bytes = std::fs::read(&path).unwrap();
                    if accepts(&bytes) != expected {
                        failures.push(path.display().to_string());
                    }
                }
            }
        }
        assert!(failures.is_empty(), "{failures:#?}");
    }

    #[test]
    fn substitutes_slot_bindings() {
        let template = json!({ "jobId": { "bind": "slot.jobId" }, "deep": [{ "bind": "slot.a.b" }], "missing": { "bind": "slot.nope" }, "lit": 3 });
        let context = json!({ "jobId": "job_123", "a": { "b": true } });
        let out = substitute_slot_bindings(&template, context.as_object().unwrap());
        assert_eq!(
            out,
            json!({ "jobId": "job_123", "deep": [true], "missing": null, "lit": 3 })
        );
    }

    #[test]
    fn name_patterns() {
        assert!(is_primitive_name("job.details.sidebar"));
        assert!(is_primitive_name("users.listSupervisors"));
        assert!(!is_primitive_name("jobs"));
        assert!(!is_primitive_name("Jobs.get"));
        assert!(is_feature_id("installation-compliance"));
        assert!(!is_feature_id("installation--compliance"));
        assert!(!is_feature_id("-x"));
        assert!(is_opaque_id("tenant-a"));
        assert!(!is_opaque_id("-tenant"));
        assert!(is_bind_path("slot.jobId"));
        assert!(!is_bind_path("slot"));
        assert!(!is_bind_path("data.a.b.c.d.e.f.g"));
    }

    #[test]
    fn relative_paths() {
        assert!(check_relative_path("features/installation-compliance").is_ok());
        assert!(check_relative_path("contracts/fieldservice.contract.json").is_ok());
        for bad in [
            "",
            "/etc/passwd",
            "../x",
            "a/../b",
            "a//b",
            "./a",
            "a\\b",
            ".hidden",
            "a..b",
            "a/",
            "a b",
        ] {
            assert!(check_relative_path(bad).is_err(), "{bad}");
        }
    }
}
