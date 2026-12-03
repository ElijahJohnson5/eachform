//! **Runtime-local drafts** of the Phase 2 documents (`docs/plans/phase2-shared-contracts.md`
//! §1, §3, §4), until P2-P makes them canonical in `protocol/` and `adaptive_protocol`.
//!
//! Everything draft-shaped lives in this one module, so the swap is local:
//!
//! | Draft here                                    | Becomes                                                  |
//! | --------------------------------------------- | -------------------------------------------------------- |
//! | [`FeatureStorage`], [`Collection`]            | the protocol's `feature-storage` document and its types  |
//! | [`DraftUiTree`], [`Node`], [`DataSource`] …   | the protocol's extended `ui-tree` (`UiTree`, `UiNode`)   |
//! | [`SlotResolution`], [`ResolvedPanel`] …       | the protocol's extended `slot-resolution`                |
//! | `*.draft.schema.json` + [`decode_ui_tree`] …  | `adaptive_protocol::decode::<T>` (limits, parse, schema, semantic) |
//!
//! What stays after the swap is the runtime's own cross-checking against the bundle, the contract
//! and the grants (`installations`, `api::handlers`), which only reads these types.
//!
//! Rules: a Phase 1 tree is always validated by the protocol first and only falls back to this
//! draft when it uses Phase 2 constructs, so Phase 1 bundles keep their exact Phase 1 checks.
//! Panels that use no Phase 2 construct serialize to exactly the Phase 1 `slot-resolution` shape:
//! the new panel members are omitted when empty.

use std::collections::{BTreeMap, BTreeSet};
use std::sync::OnceLock;

use adaptive_protocol::{
    AlertTone, BadgeTone, Binding, Condition, DataRequest, DataRequestTemplate, Document,
    Expression, KeyValueItem, Limits, MAX_CONDITION_DEPTH, MAX_UI_TREE_DEPTH, MAX_UI_TREE_NODES,
    SCHEMA_BASE_URI, StackGap, TextTone, check_limits, normalize_integers, parse_strict,
};
use jsonschema::{Draft, Registry, Validator};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Number, Value, json};

/// Pre-parse limits of a `feature-storage` file (draft: same as a feature manifest).
pub const STORAGE_LIMITS: Limits = Limits {
    max_bytes: 64 * 1024,
    max_depth: 32,
};
/// Most forms in one tree (contract §6).
pub const MAX_FORMS: usize = 4;
/// Most fields in one form (contract §6).
pub const MAX_FORM_FIELDS: usize = 32;
/// Most record data sources in one tree (contract §6).
pub const MAX_RECORD_SOURCES: usize = 4;
/// Default `maxRecordBytes` of a collection (contract §6).
pub const DEFAULT_MAX_RECORD_BYTES: u64 = 8 * 1024;
/// Most errors quoted from one schema validation.
const MAX_REPORTED_ERRORS: usize = 3;

// ---------------------------------------------------------------------------------------------
// Schemas
// ---------------------------------------------------------------------------------------------

const DRAFT_BASE_URI: &str = "https://adaptive.invalid/runtime-draft/v1/";
const COMMON_SCHEMA: &str = include_str!("../../../../protocol/schemas/common.schema.json");
const UI_TREE_SCHEMA: &str = include_str!("ui-tree.draft.schema.json");
const STORAGE_SCHEMA: &str = include_str!("feature-storage.draft.schema.json");

struct Validators {
    ui_tree: Validator,
    storage: Validator,
}

fn build_validators() -> Result<Validators, String> {
    let parse = |name: &str, text: &str| {
        serde_json::from_str::<Value>(text).map_err(|e| format!("{name} is not JSON: {e}"))
    };
    let registry = Registry::new()
        .extend([
            (
                format!("{SCHEMA_BASE_URI}common.schema.json"),
                parse("common.schema.json", COMMON_SCHEMA)?,
            ),
            (
                format!("{DRAFT_BASE_URI}ui-tree.schema.json"),
                parse("ui-tree.draft.schema.json", UI_TREE_SCHEMA)?,
            ),
            (
                format!("{DRAFT_BASE_URI}feature-storage.schema.json"),
                parse("feature-storage.draft.schema.json", STORAGE_SCHEMA)?,
            ),
        ])
        .and_then(jsonschema::RegistryBuilder::prepare)
        .map_err(|e| format!("draft schema registry: {e}"))?;
    let build = |file: &str| {
        jsonschema::options()
            .with_draft(Draft::Draft202012)
            .offline()
            .should_validate_formats(false)
            .with_registry(&registry)
            .build(&json!({
                "$schema": "https://json-schema.org/draft/2020-12/schema",
                "$ref": format!("{DRAFT_BASE_URI}{file}"),
            }))
            .map_err(|e| format!("{file}: {e}"))
    };
    Ok(Validators {
        ui_tree: build("ui-tree.schema.json")?,
        storage: build("feature-storage.schema.json")?,
    })
}

fn validators() -> Result<&'static Validators, String> {
    static VALIDATORS: OnceLock<Result<Validators, String>> = OnceLock::new();
    VALIDATORS
        .get_or_init(build_validators)
        .as_ref()
        .map_err(|e| format!("draft schemas unavailable: {e}"))
}

fn schema_errors(validator: &Validator, value: &Value) -> Result<(), String> {
    let errors: Vec<String> = validator
        .iter_errors(value)
        .take(MAX_REPORTED_ERRORS)
        .map(|error| format!("{}: {error}", error.instance_path()))
        .collect();
    if errors.is_empty() {
        Ok(())
    } else {
        Err(format!("draft schema: {}", errors.join("; ")))
    }
}

/// Limits → strict parse → draft schema, then the typed decode.
fn decode_draft<T: for<'de> Deserialize<'de>>(
    bytes: &[u8],
    limits: Limits,
    validator: impl FnOnce(&Validators) -> &Validator,
) -> Result<T, String> {
    check_limits(bytes, limits).map_err(|e| e.to_string())?;
    let mut value = parse_strict(bytes).map_err(|e| e.to_string())?;
    schema_errors(validator(validators()?), &value)?;
    normalize_integers(&mut value);
    serde_json::from_value(value).map_err(|e| format!("decode: {e}"))
}

// ---------------------------------------------------------------------------------------------
// Feature storage (contract §1)
// ---------------------------------------------------------------------------------------------

/// A feature's storage declaration (the file its manifest's `storage` entry pins).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct FeatureStorage {
    /// Protocol major version (1).
    pub protocol: u32,
    /// Collections by name.
    pub collections: BTreeMap<String, Collection>,
}

/// One collection: a versioned record schema with declared indexes.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Collection {
    /// Schema version (additive changes only; the SDK checks records against it).
    pub version: u64,
    /// JSON Schema 2020-12 of the record body (`type: object`, `additionalProperties: false`).
    pub record: Map<String, Value>,
    /// Indexed top-level scalar fields.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub indexes: Vec<String>,
    /// Largest record body in bytes (default 8 KiB, at most 64 KiB).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub max_record_bytes: Option<u64>,
    /// Most records one tenant may hold.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub max_records_per_tenant: Option<u64>,
}

impl Collection {
    /// The record schema's top-level property schemas.
    #[must_use]
    pub fn properties(&self) -> Option<&Map<String, Value>> {
        self.record.get("properties").and_then(Value::as_object)
    }

    /// The record schema's required properties.
    #[must_use]
    pub fn required(&self) -> BTreeSet<&str> {
        self.record
            .get("required")
            .and_then(Value::as_array)
            .map(|names| names.iter().filter_map(Value::as_str).collect())
            .unwrap_or_default()
    }
}

/// Decodes and checks a `feature-storage` file: limits, strict parse, draft schema, and the
/// rules JSON Schema cannot express: every record schema compiles offline, every `required`
/// entry is a declared property, and every index names a top-level property whose `type` is
/// `string`, `integer` or `boolean`.
///
/// # Errors
///
/// The first violation, naming the collection.
pub fn decode_storage(bytes: &[u8]) -> Result<FeatureStorage, String> {
    let storage: FeatureStorage = decode_draft(bytes, STORAGE_LIMITS, |v| &v.storage)?;
    for (name, collection) in &storage.collections {
        let at = format!("collection `{name}`");
        jsonschema::options()
            .with_draft(Draft::Draft202012)
            .offline()
            .should_validate_formats(false)
            .build(&Value::Object(collection.record.clone()))
            .map_err(|e| format!("{at}: record schema does not compile: {e}"))?;
        let properties = collection.properties().cloned().unwrap_or_default();
        for required in collection.required() {
            if !properties.contains_key(required) {
                return Err(format!(
                    "{at}: required property `{required}` is not in `properties`"
                ));
            }
        }
        for index in &collection.indexes {
            let scalar = properties.get(index).is_some_and(|schema| {
                let types = schema_types(schema);
                !types.is_empty()
                    && types
                        .iter()
                        .all(|t| matches!(t.as_str(), "string" | "integer" | "boolean" | "null"))
                    && types.iter().any(|t| t != "null")
            });
            if !scalar {
                return Err(format!(
                    "{at}: index `{index}` is not a top-level string, integer or boolean property"
                ));
            }
        }
    }
    Ok(storage)
}

/// The `type` keyword of a property schema as a list (empty if absent or malformed).
#[must_use]
pub fn schema_types(schema: &Value) -> Vec<String> {
    match schema.get("type") {
        Some(Value::String(t)) => vec![t.clone()],
        Some(Value::Array(types)) => types
            .iter()
            .filter_map(Value::as_str)
            .map(str::to_owned)
            .collect(),
        _ => Vec::new(),
    }
}

// ---------------------------------------------------------------------------------------------
// UI tree (contract §3)
// ---------------------------------------------------------------------------------------------

/// A Phase 2 UI tree: the Phase 1 subset plus record sources, forms, fields, lists and buttons.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct DraftUiTree {
    /// Protocol major version (1).
    pub protocol: u32,
    /// Data sources by key.
    pub data: BTreeMap<String, DataSource>,
    /// Root node.
    pub root: Node,
}

/// A data source: a host resource call (Phase 1) or a feature-storage record.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(untagged)]
pub enum DataSource {
    /// `{"resource": …, "input": …}`.
    Resource(DataRequestTemplate),
    /// `{"record": {"collection": …, "id": …}}`.
    Record(RecordSource),
}

/// `{"record": …}`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RecordSource {
    /// The record.
    pub record: RecordRef,
}

/// A record of a declared collection; `id` is a literal or a `slot.*` binding.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RecordRef {
    /// Collection name.
    pub collection: String,
    /// Record id literal or `{"bind": "slot.…"}`.
    pub id: Expression,
}

/// A host action call: a form's `thenAction` (no `input` binding is evaluated by the runtime).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ActionCall {
    /// Action name.
    pub name: String,
    /// Action input: literals, `slot.*`/`data.*` bindings and `form.<field>` values.
    pub input: BTreeMap<String, Expression>,
}

/// What submitting a form does; at least one member is present.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct FormSubmit {
    /// Write the form's values as this record (compare-and-set, by the SDK).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub save_record: Option<RecordRef>,
    /// Then call this host action.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub then_action: Option<ActionCall>,
}

/// Kind of an `input` node.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum InputType {
    /// Text.
    Text,
    /// Number.
    Number,
}

/// One `select` option.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SelectOption {
    /// Submitted value.
    pub value: String,
    /// Shown label.
    pub label: String,
}

/// One UI node (the Phase 1 nodes plus the Phase 2 ones).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(
    tag = "type",
    rename_all = "camelCase",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
pub enum Node {
    Stack {
        children: Vec<Node>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        gap: Option<StackGap>,
    },
    Text {
        value: Expression,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        tone: Option<TextTone>,
    },
    Badge {
        value: Expression,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        tone: Option<BadgeTone>,
    },
    Alert {
        tone: AlertTone,
        body: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        title: Option<String>,
    },
    KeyValue {
        items: Vec<KeyValueItem>,
    },
    When {
        test: Condition,
        then: Box<Node>,
        #[serde(default, rename = "else", skip_serializing_if = "Option::is_none")]
        otherwise: Option<Box<Node>>,
    },
    Form {
        id: String,
        submit: FormSubmit,
        children: Vec<Node>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        submit_label: Option<String>,
    },
    Checkbox {
        name: String,
        label: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        value: Option<Expression>,
    },
    Input {
        name: String,
        label: String,
        input_type: InputType,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        max_length: Option<u64>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        min: Option<Number>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        max: Option<Number>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        value: Option<Expression>,
    },
    Select {
        name: String,
        label: String,
        options: Vec<SelectOption>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        value: Option<Expression>,
    },
    List {
        items: Binding,
        item: Box<Node>,
    },
    Button {
        label: String,
        action: String,
        input: BTreeMap<String, Expression>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        confirm: Option<String>,
    },
}

/// A form field as the runtime checks it against a collection's record schema.
#[derive(Debug, Clone, PartialEq)]
pub enum FieldKind {
    /// `checkbox`: a boolean.
    Checkbox,
    /// `input` of type `text`: a string, at most `max_length` characters.
    Text {
        /// The input's `maxLength`.
        max_length: Option<u64>,
    },
    /// `input` of type `number`.
    Number,
    /// `select`: one of the option values.
    Select {
        /// Option values.
        options: Vec<String>,
    },
}

impl FieldKind {
    /// Node type name for diagnostics.
    #[must_use]
    pub fn label(&self) -> &'static str {
        match self {
            Self::Checkbox => "checkbox",
            Self::Text { .. } => "text input",
            Self::Number => "number input",
            Self::Select { .. } => "select",
        }
    }
}

/// A form found in a tree.
#[derive(Debug, Clone, PartialEq)]
pub struct FormInfo {
    /// Form id.
    pub id: String,
    /// Its submit spec.
    pub submit: FormSubmit,
    /// Fields by name.
    pub fields: BTreeMap<String, FieldKind>,
}

/// A button found in a tree.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ButtonInfo {
    /// Action name.
    pub action: String,
    /// Action input (literals and `slot.*`/`data.*` bindings).
    pub input: BTreeMap<String, Expression>,
}

/// The Phase 2 constructs of a tree, collected once at load.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct TreeSummary {
    /// Forms in tree order.
    pub forms: Vec<FormInfo>,
    /// Buttons in tree order.
    pub buttons: Vec<ButtonInfo>,
}

impl TreeSummary {
    /// Every action the tree can trigger (forms' `thenAction` and buttons), with the inputs.
    pub fn actions(&self) -> impl Iterator<Item = (&str, &BTreeMap<String, Expression>)> {
        self.forms
            .iter()
            .filter_map(|form| form.submit.then_action.as_ref())
            .map(|call| (call.name.as_str(), &call.input))
            .chain(
                self.buttons
                    .iter()
                    .map(|button| (button.action.as_str(), &button.input)),
            )
    }
}

impl DraftUiTree {
    /// Record sources by data key.
    pub fn record_sources(&self) -> impl Iterator<Item = (&str, &RecordRef)> {
        self.data.iter().filter_map(|(key, source)| match source {
            DataSource::Record(source) => Some((key.as_str(), &source.record)),
            DataSource::Resource(_) => None,
        })
    }
}

/// Node types only Phase 2 trees have.
const PHASE2_NODES: [&str; 6] = ["form", "checkbox", "input", "select", "list", "button"];

/// Whether a tree file uses any Phase 2 construct (a record data source or a Phase 2 node type
/// anywhere), so a refusal can quote the draft rules instead of the Phase 1 ones. Only reads
/// documents within the `ui-tree` limits; anything else is not Phase 2.
#[must_use]
pub fn uses_phase2(bytes: &[u8]) -> bool {
    fn walk(value: &Value) -> bool {
        match value {
            Value::Object(members) => {
                let typed = members
                    .get("type")
                    .and_then(Value::as_str)
                    .is_some_and(|t| PHASE2_NODES.contains(&t));
                typed || members.values().any(walk)
            }
            Value::Array(items) => items.iter().any(walk),
            _ => false,
        }
    }
    if check_limits(bytes, Document::UiTree.limits()).is_err() {
        return false;
    }
    let Ok(tree) = parse_strict(bytes) else {
        return false;
    };
    let records = tree
        .get("data")
        .and_then(Value::as_object)
        .is_some_and(|data| data.values().any(|source| source.get("record").is_some()));
    records || tree.get("root").is_some_and(walk)
}

/// Decodes a tree with Phase 2 constructs: limits (the protocol's `ui-tree` limits), strict
/// parse, the draft schema, then the semantic rules ([`summarize`]).
///
/// # Errors
///
/// The first violation.
pub fn decode_ui_tree(bytes: &[u8]) -> Result<(DraftUiTree, TreeSummary), String> {
    let tree: DraftUiTree = decode_draft(bytes, Document::UiTree.limits(), |v| &v.ui_tree)?;
    let summary = summarize(&tree)?;
    Ok((tree, summary))
}

/// The semantic rules of a schema-valid draft tree, and its forms and buttons:
///
/// - the Phase 1 rules: at most 200 nodes, 12 deep, conditions 4 deep, and every `data.<key>`
///   binding names a declared key;
/// - at most [`MAX_RECORD_SOURCES`] record sources and [`MAX_FORMS`] forms, form ids unique;
/// - `checkbox`, `input` and `select` only inside a form, at most [`MAX_FORM_FIELDS`] per form,
///   names unique within it; no form inside a form or a list, no field inside a list, no button
///   inside a form (buttons are the action trigger outside forms);
/// - `item.*` bindings only inside a list's `item`;
/// - every `form.<name>` binding in a `thenAction.input` names a field of that form;
/// - number inputs only take `min`/`max` (`min` ≤ `max`), text inputs only `maxLength`; select
///   option values are unique.
///
/// # Errors
///
/// The first violation.
pub fn summarize(tree: &DraftUiTree) -> Result<TreeSummary, String> {
    let records = tree.record_sources().count();
    if records > MAX_RECORD_SOURCES {
        return Err(format!(
            "{records} record sources, at most {MAX_RECORD_SOURCES} are allowed"
        ));
    }
    let mut walk = Walk {
        data_keys: tree.data.keys().map(String::as_str).collect(),
        count: 0,
        summary: TreeSummary::default(),
    };
    walk.node(&tree.root, 1, Scope::default())?;
    let summary = walk.summary;
    if summary.forms.len() > MAX_FORMS {
        return Err(format!(
            "{} forms, at most {MAX_FORMS} are allowed",
            summary.forms.len()
        ));
    }
    let mut ids = BTreeSet::new();
    for form in &summary.forms {
        if !ids.insert(form.id.as_str()) {
            return Err(format!("form id `{}` is used twice", form.id));
        }
        if let Some(call) = &form.submit.then_action {
            for (field, value) in &call.input {
                if let Expression::Bind(Binding { bind }) = value
                    && let Some(name) = bind.strip_prefix("form.")
                    && !form.fields.contains_key(name)
                {
                    return Err(format!(
                        "form `{}`: thenAction input `{field}` binds `{bind}`, which is not a field of the form",
                        form.id
                    ));
                }
            }
        }
    }
    Ok(summary)
}

#[derive(Debug, Clone, Copy, Default)]
struct Scope {
    /// Index of the enclosing form in `summary.forms`.
    form: Option<usize>,
    in_list: bool,
}

struct Walk<'a> {
    data_keys: BTreeSet<&'a str>,
    count: usize,
    summary: TreeSummary,
}

impl Walk<'_> {
    fn node(&mut self, node: &Node, depth: usize, scope: Scope) -> Result<(), String> {
        self.count += 1;
        if self.count > MAX_UI_TREE_NODES {
            return Err(format!("more than {MAX_UI_TREE_NODES} nodes"));
        }
        if depth > MAX_UI_TREE_DEPTH {
            return Err(format!("node depth exceeds {MAX_UI_TREE_DEPTH}"));
        }
        match node {
            Node::Stack { children, .. } => self.children(children, depth, scope),
            Node::Text { value, .. } | Node::Badge { value, .. } => self.expression(value, scope),
            Node::Alert { .. } => Ok(()),
            Node::KeyValue { items } => items
                .iter()
                .try_for_each(|item| self.expression(&item.value, scope)),
            Node::When {
                test,
                then,
                otherwise,
            } => {
                self.condition(test, 1, scope)?;
                self.node(then, depth + 1, scope)?;
                match otherwise {
                    Some(otherwise) => self.node(otherwise, depth + 1, scope),
                    None => Ok(()),
                }
            }
            Node::Form {
                id,
                submit,
                children,
                ..
            } => {
                if scope.form.is_some() {
                    return Err(format!("form `{id}` is inside another form"));
                }
                if scope.in_list {
                    return Err(format!("form `{id}` is inside a list"));
                }
                if let Some(record) = &submit.save_record {
                    self.expression(&record.id, scope)?;
                }
                if let Some(call) = &submit.then_action {
                    call.input
                        .values()
                        .try_for_each(|value| self.expression(value, scope))?;
                }
                self.summary.forms.push(FormInfo {
                    id: id.clone(),
                    submit: submit.clone(),
                    fields: BTreeMap::new(),
                });
                let inner = Scope {
                    form: Some(self.summary.forms.len() - 1),
                    ..scope
                };
                self.children(children, depth, inner)
            }
            Node::Checkbox { name, value, .. } => {
                self.optional(value.as_ref(), scope)?;
                self.field(name, FieldKind::Checkbox, scope)
            }
            Node::Input {
                name,
                input_type,
                max_length,
                min,
                max,
                value,
                ..
            } => {
                self.optional(value.as_ref(), scope)?;
                let kind = match input_type {
                    InputType::Text => {
                        if min.is_some() || max.is_some() {
                            return Err(format!("text input `{name}` has `min` or `max`"));
                        }
                        FieldKind::Text {
                            max_length: *max_length,
                        }
                    }
                    InputType::Number => {
                        if max_length.is_some() {
                            return Err(format!("number input `{name}` has `maxLength`"));
                        }
                        if let (Some(min), Some(max)) = (min, max)
                            && min.as_f64() > max.as_f64()
                        {
                            return Err(format!("number input `{name}` has `min` above `max`"));
                        }
                        FieldKind::Number
                    }
                };
                self.field(name, kind, scope)
            }
            Node::Select {
                name,
                options,
                value,
                ..
            } => {
                self.optional(value.as_ref(), scope)?;
                let mut values = BTreeSet::new();
                for option in options {
                    if !values.insert(option.value.as_str()) {
                        return Err(format!(
                            "select `{name}` lists option value `{}` twice",
                            option.value
                        ));
                    }
                }
                let options = options.iter().map(|o| o.value.clone()).collect();
                self.field(name, FieldKind::Select { options }, scope)
            }
            Node::List { items, item } => {
                self.binding(&items.bind, scope)?;
                let inner = Scope {
                    in_list: true,
                    ..scope
                };
                self.node(item, depth + 1, inner)
            }
            Node::Button {
                label,
                action,
                input,
                ..
            } => {
                if scope.form.is_some() {
                    return Err(format!(
                        "button `{label}` is inside a form (forms trigger actions with thenAction)"
                    ));
                }
                input
                    .values()
                    .try_for_each(|value| self.expression(value, scope))?;
                self.summary.buttons.push(ButtonInfo {
                    action: action.clone(),
                    input: input.clone(),
                });
                Ok(())
            }
        }
    }

    fn children(&mut self, children: &[Node], depth: usize, scope: Scope) -> Result<(), String> {
        children
            .iter()
            .try_for_each(|child| self.node(child, depth + 1, scope))
    }

    fn field(&mut self, name: &str, kind: FieldKind, scope: Scope) -> Result<(), String> {
        let label = kind.label();
        let Some(form) = scope
            .form
            .and_then(|index| self.summary.forms.get_mut(index))
        else {
            return Err(format!("{label} `{name}` is outside a form"));
        };
        if scope.in_list {
            return Err(format!("{label} `{name}` is inside a list"));
        }
        if form.fields.insert(name.to_owned(), kind).is_some() {
            return Err(format!("form `{}` has two fields named `{name}`", form.id));
        }
        if form.fields.len() > MAX_FORM_FIELDS {
            return Err(format!(
                "form `{}` has more than {MAX_FORM_FIELDS} fields",
                form.id
            ));
        }
        Ok(())
    }

    fn optional(&self, expression: Option<&Expression>, scope: Scope) -> Result<(), String> {
        expression.map_or(Ok(()), |e| self.expression(e, scope))
    }

    fn expression(&self, expression: &Expression, scope: Scope) -> Result<(), String> {
        match expression {
            Expression::Bind(Binding { bind }) => self.binding(bind, scope),
            Expression::Literal(_) => Ok(()),
        }
    }

    fn binding(&self, path: &str, scope: Scope) -> Result<(), String> {
        let mut segments = path.split('.');
        match segments.next() {
            Some("data") => {
                let key = segments.next().unwrap_or("");
                if !self.data_keys.contains(key) {
                    return Err(format!(
                        "binding `{path}` names undeclared data key `{key}`"
                    ));
                }
            }
            Some("item") if !scope.in_list => {
                return Err(format!("binding `{path}` is outside a list item"));
            }
            _ => {}
        }
        Ok(())
    }

    fn condition(&self, condition: &Condition, depth: usize, scope: Scope) -> Result<(), String> {
        if depth > MAX_CONDITION_DEPTH {
            return Err(format!("condition nesting exceeds {MAX_CONDITION_DEPTH}"));
        }
        match condition {
            Condition::Eq([a, b]) | Condition::Ne([a, b]) => {
                self.expression(a, scope)?;
                self.expression(b, scope)
            }
            Condition::Gt(a, _) | Condition::Lt(a, _) | Condition::Truthy(a) => {
                self.expression(a, scope)
            }
            Condition::Not(inner) => self.condition(inner, depth + 1, scope),
            Condition::All(items) | Condition::Any(items) => items
                .iter()
                .try_for_each(|item| self.condition(item, depth + 1, scope)),
        }
    }
}

/// Whether `id` is a valid record id (`^[A-Za-z0-9_-]{1,64}$`).
#[must_use]
pub fn is_record_id(id: &str) -> bool {
    (1..=64).contains(&id.len())
        && id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
}

// ---------------------------------------------------------------------------------------------
// Slot resolution (runtime → host SDK)
// ---------------------------------------------------------------------------------------------

/// Panels for one slot and tenant: the Phase 1 `slot-resolution` with Phase 2 panels.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SlotResolution {
    /// Pinned installation generation.
    pub generation: u64,
    /// W3C trace-id.
    pub trace_id: String,
    /// Panels, possibly none.
    pub panels: Vec<ResolvedPanel>,
}

/// One panel with what the host must resolve for it and what it may write or trigger. A panel
/// without Phase 2 constructs has exactly the Phase 1 members.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ResolvedPanel {
    /// Feature id.
    pub feature: String,
    /// Panel id within the feature.
    pub panel_id: String,
    /// UI tree, as loaded.
    pub tree: DraftUiTree,
    /// Data sources by key (exactly the tree's keys), with `slot.*` bindings substituted.
    pub data: BTreeMap<String, ResolvedSource>,
    /// Declarations of the collections the panel reads or writes (for the SDK's validation).
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub collections: BTreeMap<String, Collection>,
    /// The panel's forms by id, with record ids substituted.
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub forms: BTreeMap<String, ResolvedForm>,
    /// Every action the panel may trigger (forms and buttons), each granted to the installation.
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub actions: BTreeMap<String, ResolvedAction>,
}

/// A data source with concrete input.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(untagged)]
pub enum ResolvedSource {
    /// A host resource call (Phase 1 `DataRequest`).
    Resource(DataRequest),
    /// A record read by the SDK from feature storage; a missing record binds as `null`.
    Record {
        /// The record.
        record: ResolvedRecord,
    },
}

/// A concrete record reference.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ResolvedRecord {
    /// Collection name (declared by the feature, granted to the installation).
    pub collection: String,
    /// Record id after substitution (`^[A-Za-z0-9_-]{1,64}$`).
    pub id: String,
}

/// What submitting one form writes and triggers.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ResolvedForm {
    /// The record the form writes.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub save_record: Option<ResolvedRecord>,
    /// The action called after the write (a key of the panel's `actions`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub then_action: Option<String>,
}

/// An action the panel may trigger.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ResolvedAction {
    /// The contract's version of the action.
    pub version: String,
}

#[cfg(test)]
#[allow(
    clippy::needless_pass_by_value,
    reason = "test helpers take json! values"
)]
mod tests {
    use super::*;

    fn tree(root: Value, data: Value) -> Result<(DraftUiTree, TreeSummary), String> {
        let bytes = serde_json::to_vec(&json!({ "protocol": 1, "data": data, "root": root }))
            .map_err(|e| e.to_string())?;
        decode_ui_tree(&bytes)
    }

    fn form(children: Value, submit: Value) -> Value {
        json!({ "type": "form", "id": "inspection", "submit": submit, "children": children })
    }

    fn save() -> Value {
        json!({ "saveRecord": { "collection": "inspections", "id": { "bind": "slot.jobId" } } })
    }

    #[test]
    fn draft_schemas_compile() {
        assert!(validators().is_ok());
    }

    #[test]
    fn a_phase2_tree_decodes_and_is_summarized() {
        let (tree, summary) = tree(
            json!({ "type": "stack", "children": [
                form(json!([
                    { "type": "checkbox", "name": "photos", "label": "Photos", "value": { "bind": "data.inspection.photos" } },
                    { "type": "input", "name": "notes", "label": "Notes", "inputType": "text", "maxLength": 200 },
                    { "type": "input", "name": "count", "label": "Count", "inputType": "number", "min": 0, "max": 5 },
                    { "type": "select", "name": "result", "label": "Result", "options": [{ "value": "pass", "label": "Pass" }] }
                ]), json!({
                    "saveRecord": { "collection": "inspections", "id": { "bind": "slot.jobId" } },
                    "thenAction": { "name": "jobs.recordInspection", "input": { "jobId": { "bind": "slot.jobId" }, "photos": { "bind": "form.photos" } } }
                })),
                { "type": "list", "items": { "bind": "data.job.tags" }, "item": { "type": "text", "value": { "bind": "item.name" } } },
                { "type": "button", "label": "Approve", "action": "jobs.approve", "input": { "jobId": { "bind": "slot.jobId" } }, "confirm": "Sure?" }
            ]}),
            json!({
                "job": { "resource": "jobs.get", "input": { "jobId": { "bind": "slot.jobId" } } },
                "inspection": { "record": { "collection": "inspections", "id": { "bind": "slot.jobId" } } }
            }),
        )
        .unwrap();
        assert_eq!(tree.record_sources().count(), 1);
        assert_eq!(summary.forms.len(), 1);
        assert_eq!(summary.forms[0].fields.len(), 4);
        let actions: Vec<&str> = summary.actions().map(|(name, _)| name).collect();
        assert_eq!(actions, ["jobs.recordInspection", "jobs.approve"]);
        // Serializes back to what was read.
        let value = serde_json::to_value(&tree).unwrap();
        assert_eq!(
            value["data"]["inspection"]["record"]["collection"],
            "inspections"
        );
        assert_eq!(
            value["root"]["children"][0]["submit"]["thenAction"]["name"],
            "jobs.recordInspection"
        );
    }

    #[test]
    fn semantic_rules_refuse_misplaced_and_inconsistent_nodes() {
        let checkbox = json!({ "type": "checkbox", "name": "photos", "label": "Photos" });
        let cases = [
            (
                "field outside a form",
                checkbox.clone(),
                "is outside a form",
            ),
            (
                "duplicate field",
                form(json!([checkbox, checkbox]), save()),
                "two fields named `photos`",
            ),
            (
                "nested form",
                form(json!([form(json!([]), save())]), save()),
                "is inside another form",
            ),
            (
                "form in a list",
                json!({ "type": "list", "items": { "bind": "slot.items" }, "item": form(json!([]), save()) }),
                "is inside a list",
            ),
            (
                "button in a form",
                form(
                    json!([{ "type": "button", "label": "Go", "action": "jobs.approve", "input": {} }]),
                    save(),
                ),
                "is inside a form",
            ),
            (
                "item binding outside a list",
                json!({ "type": "text", "value": { "bind": "item.name" } }),
                "outside a list item",
            ),
            (
                "form binding to a missing field",
                form(
                    json!([checkbox]),
                    json!({ "thenAction": { "name": "jobs.recordInspection", "input": { "x": { "bind": "form.wiring" } } } }),
                ),
                "not a field of the form",
            ),
            (
                "number bounds reversed",
                form(
                    json!([{ "type": "input", "name": "n", "label": "N", "inputType": "number", "min": 5, "max": 1 }]),
                    save(),
                ),
                "`min` above `max`",
            ),
            (
                "undeclared data key",
                json!({ "type": "text", "value": { "bind": "data.nope.x" } }),
                "undeclared data key `nope`",
            ),
            (
                "empty submit",
                form(json!([]), json!({})),
                "draft schema: /root",
            ),
            (
                "form binding outside thenAction",
                json!({ "type": "text", "value": { "bind": "form.photos" } }),
                "draft schema",
            ),
            (
                "script-like node",
                json!({ "type": "html", "value": "<b>x</b>" }),
                "draft schema",
            ),
        ];
        for (label, root, expected) in cases {
            let error = tree(root, json!({})).map(|_| ()).unwrap_err();
            assert!(error.contains(expected), "{label}: {error}");
        }
        let five_forms: Vec<Value> = (0..5)
            .map(|i| json!({ "type": "form", "id": format!("f{i}"), "submit": save(), "children": [] }))
            .collect();
        let error = tree(
            json!({ "type": "stack", "children": five_forms }),
            json!({}),
        )
        .unwrap_err();
        assert!(error.contains("5 forms"), "{error}");
        let duplicate_ids = json!({ "type": "stack", "children": [form(json!([]), save()), form(json!([]), save())] });
        let error = tree(duplicate_ids, json!({})).unwrap_err();
        assert!(error.contains("used twice"), "{error}");
        let records: Map<String, Value> = (0..5)
            .map(|i| {
                (
                    format!("r{i}"),
                    json!({ "record": { "collection": "inspections", "id": "x" } }),
                )
            })
            .collect();
        let error = tree(
            json!({ "type": "stack", "children": [] }),
            Value::Object(records),
        )
        .unwrap_err();
        assert!(error.contains("5 record sources"), "{error}");
    }

    #[test]
    fn storage_documents_are_checked() {
        let storage = |collection: Value| {
            serde_json::to_vec(
                &json!({ "protocol": 1, "collections": { "inspections": collection } }),
            )
            .unwrap()
        };
        let record = json!({
            "type": "object",
            "additionalProperties": false,
            "required": ["photos"],
            "properties": { "photos": { "type": "boolean" }, "jobId": { "type": "string" }, "tags": { "type": "array" } }
        });
        let ok = decode_storage(&storage(
            json!({ "version": 1, "record": record, "indexes": ["jobId"] }),
        ))
        .unwrap();
        assert_eq!(
            ok.collections["inspections"].required(),
            BTreeSet::from(["photos"])
        );
        let cases = [
            (
                json!({ "version": 1, "record": record, "indexes": ["tags"] }),
                "index `tags`",
            ),
            (
                json!({ "version": 1, "record": record, "indexes": ["nope"] }),
                "index `nope`",
            ),
            (
                json!({ "version": 0, "record": record }),
                "draft schema: /collections/inspections/version",
            ),
            (
                json!({ "version": 1, "record": { "type": "object", "properties": {} } }),
                "draft schema",
            ),
            (
                json!({ "version": 1, "record": { "type": "object", "additionalProperties": false, "properties": { "a": { "$ref": "https://example.com/x" } } } }),
                "does not compile",
            ),
            (
                json!({ "version": 1, "record": { "type": "object", "additionalProperties": false, "required": ["b"], "properties": {} } }),
                "required property `b`",
            ),
            (
                json!({ "version": 1, "record": record, "maxRecordBytes": 65537 }),
                "draft schema",
            ),
        ];
        for (collection, expected) in cases {
            let error = decode_storage(&storage(collection)).unwrap_err();
            assert!(error.contains(expected), "{expected}: {error}");
        }
        let error = decode_storage(br#"{"protocol":1,"collections":{"Bad_Name":{}}}"#).unwrap_err();
        assert!(error.contains("draft schema"), "{error}");
    }

    #[test]
    fn phase2_constructs_are_detected() {
        let phase1 = br#"{"protocol":1,"data":{"job":{"resource":"jobs.get","input":{}}},"root":{"type":"stack","children":[{"type":"text","value":"input"}]}}"#;
        assert!(!uses_phase2(phase1));
        let record = br#"{"protocol":1,"data":{"r":{"record":{"collection":"c","id":"x"}}},"root":{"type":"stack","children":[]}}"#;
        assert!(uses_phase2(record));
        let nested = br#"{"protocol":1,"data":{},"root":{"type":"when","test":{"truthy":true},"then":{"type":"button"}}}"#;
        assert!(uses_phase2(nested));
        assert!(!uses_phase2(b"not json"));
    }

    #[test]
    fn record_ids_follow_the_pattern() {
        assert!(is_record_id("job_1-A"));
        assert!(!is_record_id(""));
        assert!(!is_record_id("a/b"));
        assert!(!is_record_id(&"a".repeat(65)));
    }

    #[test]
    fn phase1_shaped_panels_omit_the_phase2_members() {
        let panel = ResolvedPanel {
            feature: "f".into(),
            panel_id: "p".into(),
            tree: DraftUiTree {
                protocol: 1,
                data: BTreeMap::new(),
                root: Node::Stack {
                    children: Vec::new(),
                    gap: None,
                },
            },
            data: BTreeMap::new(),
            collections: BTreeMap::new(),
            forms: BTreeMap::new(),
            actions: BTreeMap::new(),
        };
        let value = serde_json::to_value(&panel).unwrap();
        let keys: Vec<&String> = value.as_object().unwrap().keys().collect();
        assert_eq!(keys.len(), 4, "{keys:?}");
    }
}
