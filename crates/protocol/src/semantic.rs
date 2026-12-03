//! Cross-reference checks that JSON Schema cannot express. Run only on schema-valid values;
//! mirrored in `packages/protocol/src/semantic.ts`.

use std::collections::{BTreeMap, BTreeSet};

use serde::de::DeserializeOwned;
use serde_json::{Map, Value};

use crate::canonical::canonical_json;
use crate::compat::check_tree_storage;
use crate::documents::Document;
use crate::error::{ProtocolError, Stage};
use crate::normalize_integers;
use crate::types::{CollectionDefinition, FeatureStorage, UiTree};
use crate::validate::validate_schema;

/// Most nodes in one UI tree.
pub const MAX_UI_TREE_NODES: usize = 200;
/// Deepest node in a UI tree; the root is depth 1.
pub const MAX_UI_TREE_DEPTH: usize = 12;
/// Deepest condition nesting in a `when` test; the test itself is depth 1.
pub const MAX_CONDITION_DEPTH: usize = 4;
/// Largest canonical (RFC 8785) size of a UI tree embedded in a slot resolution or response.
pub const MAX_UI_TREE_BYTES: usize = 16 * 1024;
/// Most record sources in one UI tree.
pub const MAX_RECORD_SOURCES: usize = 4;
/// Most forms in one UI tree.
pub const MAX_FORMS: usize = 4;
/// Most fields in one form.
pub const MAX_FORM_FIELDS: usize = 32;
/// Most buttons in one UI tree.
pub const MAX_BUTTONS: usize = 16;
/// Most list elements a renderer renders (the rest are not shown).
pub const MAX_LIST_ITEMS: usize = 100;
/// Largest canonical (RFC 8785) size of a record body (the largest `maxRecordBytes`).
pub const MAX_RECORD_BODY_BYTES: usize = 64 * 1024;

/// Runs the semantic checks for `doc` on a schema-valid `value`.
///
/// # Errors
///
/// [`Stage::Semantic`] describing the first inconsistency found.
pub fn check_semantics(doc: Document, value: &Value) -> Result<(), ProtocolError> {
    let result = match doc {
        Document::ContractBundle => check_contract_bundle(value),
        Document::FeatureManifest => check_feature_manifest(value),
        Document::UiTree => check_ui_tree(value),
        Document::SlotResolution => check_panels(value, PanelKind::Resolution),
        Document::SlotResponse => check_panels(value, PanelKind::Response),
        Document::LocalInstallationConfig => check_local_installation_config(value),
        Document::FeatureStorage => check_feature_storage(value),
        Document::FeatureRecord => check_feature_record(value),
        Document::PanelResolution => check_single_panel(value, PanelKind::Authoritative),
        Document::SubmitResponse => check_single_panel(value, PanelKind::Response),
        Document::SubmitProblem => check_submit_problem(value),
        Document::GuardEnvelope
        | Document::GuardResult
        | Document::EvaluationOutcome
        | Document::JobBeforeCompleteInputV1
        | Document::SlotRequest
        | Document::PanelRequest
        | Document::SubmitRequest
        | Document::ActionAuditEvent
        | Document::RuntimeHealth => Ok(()),
    };
    result.map_err(|message| ProtocolError::new(Stage::Semantic, message))
}

fn array(value: Option<&Value>) -> &[Value] {
    value.and_then(Value::as_array).map_or(&[], Vec::as_slice)
}

fn str_of<'a>(value: &'a Value, key: &str) -> &'a str {
    value.get(key).and_then(Value::as_str).unwrap_or("")
}

fn bind_path(expression: Option<&Value>) -> Option<&str> {
    expression
        .and_then(|e| e.get("bind"))
        .and_then(Value::as_str)
}

/// Whether two values have the same canonical form.
fn same_json(a: &Value, b: &Value) -> bool {
    matches!((canonical_json(a), canonical_json(b)), (Ok(a), Ok(b)) if a == b)
}

/// The fields of the form being walked.
struct FormScope {
    id: String,
    fields: BTreeSet<String>,
}

struct TreeWalk<'a> {
    data: &'a Map<String, Value>,
    count: usize,
    forms: usize,
    buttons: usize,
    triggers: BTreeSet<String>,
    form: Option<FormScope>,
    in_list_item: bool,
}

impl TreeWalk<'_> {
    /// A `data.<key>` binding names a declared key; `item.*` appears only inside list items.
    fn check_expression(&self, expression: Option<&Value>) -> Result<(), String> {
        let Some(path) = bind_path(expression) else {
            return Ok(());
        };
        let mut segments = path.split('.');
        match segments.next() {
            Some("data") => {
                let key = segments.next().unwrap_or("");
                if !self.data.contains_key(key) {
                    return Err(format!(
                        "binding `{path}` names undeclared data key `{key}`"
                    ));
                }
            }
            Some("item") if !self.in_list_item => {
                return Err(format!("binding `{path}` is outside a list item"));
            }
            _ => {}
        }
        Ok(())
    }

    fn check_condition(&self, condition: &Value, depth: usize) -> Result<(), String> {
        if depth > MAX_CONDITION_DEPTH {
            return Err(format!("condition nesting exceeds {MAX_CONDITION_DEPTH}"));
        }
        let Some(condition) = condition.as_object() else {
            return Ok(());
        };
        for (operator, operand) in condition {
            match operator.as_str() {
                "not" => self.check_condition(operand, depth + 1)?,
                "all" | "any" => {
                    for item in array(Some(operand)) {
                        self.check_condition(item, depth + 1)?;
                    }
                }
                "truthy" => self.check_expression(Some(operand))?,
                _ => {
                    for item in array(Some(operand)) {
                        self.check_expression(Some(item))?;
                    }
                }
            }
        }
        Ok(())
    }

    fn add_trigger(&mut self, id: &str) -> Result<(), String> {
        if self.triggers.insert(id.to_owned()) {
            Ok(())
        } else {
            Err(format!("form or button id `{id}` is used twice"))
        }
    }

    fn visit(&mut self, node: &Value, depth: usize) -> Result<(), String> {
        self.count += 1;
        if self.count > MAX_UI_TREE_NODES {
            return Err(format!("more than {MAX_UI_TREE_NODES} nodes"));
        }
        if depth > MAX_UI_TREE_DEPTH {
            return Err(format!("node depth exceeds {MAX_UI_TREE_DEPTH}"));
        }
        self.check_expression(node.get("value"))?;
        for item in array(node.get("items")) {
            self.check_expression(item.get("value"))?;
        }
        match str_of(node, "type") {
            "when" => {
                if let Some(test) = node.get("test") {
                    self.check_condition(test, 1)?;
                }
            }
            "form" => return self.visit_form(node, depth),
            "checkbox" | "input" | "select" => self.visit_field(node)?,
            "list" => {
                if self.in_list_item {
                    return Err("lists cannot nest".to_owned());
                }
                self.check_expression(node.get("items"))?;
                self.in_list_item = true;
                self.visit(node.get("item").unwrap_or(&Value::Null), depth + 1)?;
                self.in_list_item = false;
                return Ok(());
            }
            "button" => {
                if self.form.is_some() {
                    return Err("a button cannot be inside a form".to_owned());
                }
                if self.in_list_item {
                    return Err("a button cannot be inside a list item".to_owned());
                }
                self.buttons += 1;
                if self.buttons > MAX_BUTTONS {
                    return Err(format!("more than {MAX_BUTTONS} buttons"));
                }
                self.add_trigger(str_of(node, "id"))?;
                if let Some(input) = node.get("input").and_then(Value::as_object) {
                    for value in input.values() {
                        self.check_expression(Some(value))?;
                    }
                }
            }
            _ => {}
        }
        for child in array(node.get("children")) {
            self.visit(child, depth + 1)?;
        }
        for field in ["then", "else"] {
            if let Some(child) = node.get(field) {
                self.visit(child, depth + 1)?;
            }
        }
        Ok(())
    }

    fn visit_form(&mut self, node: &Value, depth: usize) -> Result<(), String> {
        if self.form.is_some() {
            return Err("forms cannot nest".to_owned());
        }
        if self.in_list_item {
            return Err("a form cannot be inside a list item".to_owned());
        }
        self.forms += 1;
        if self.forms > MAX_FORMS {
            return Err(format!("more than {MAX_FORMS} forms"));
        }
        let id = str_of(node, "id");
        self.add_trigger(id)?;
        self.form = Some(FormScope {
            id: id.to_owned(),
            fields: BTreeSet::new(),
        });
        for child in array(node.get("children")) {
            self.visit(child, depth + 1)?;
        }
        let fields = self.form.take().map(|form| form.fields).unwrap_or_default();
        let submit = node.get("submit").unwrap_or(&Value::Null);
        if let Some(target) = submit.get("saveRecord") {
            let matches = self
                .data
                .values()
                .filter_map(|source| source.get("record"))
                .any(|record| same_json(record, target));
            if !matches {
                return Err(format!(
                    "form `{id}` saves a record that is not one of the tree's record sources"
                ));
            }
        }
        let input = submit
            .get("thenAction")
            .and_then(|action| action.get("input"))
            .and_then(Value::as_object);
        for value in input.into_iter().flat_map(Map::values) {
            if let Some(field) = bind_path(Some(value)).and_then(|path| path.strip_prefix("form."))
                && !fields.contains(field)
            {
                return Err(format!(
                    "form `{id}` binds `form.{field}`, which is not one of its fields"
                ));
            }
        }
        Ok(())
    }

    fn visit_field(&mut self, node: &Value) -> Result<(), String> {
        let name = str_of(node, "name");
        if self.in_list_item {
            return Err(format!("field `{name}` cannot be inside a list item"));
        }
        let Some(form) = self.form.as_mut() else {
            return Err(format!("field `{name}` is outside a form"));
        };
        if !form.fields.insert(name.to_owned()) {
            return Err(format!("form `{}` has two fields named `{name}`", form.id));
        }
        if form.fields.len() > MAX_FORM_FIELDS {
            return Err(format!(
                "form `{}` has more than {MAX_FORM_FIELDS} fields",
                form.id
            ));
        }
        if str_of(node, "type") == "select" {
            let mut values = BTreeSet::new();
            for option in array(node.get("options")) {
                if !values.insert(str_of(option, "value")) {
                    return Err(format!("select `{name}` repeats an option value"));
                }
            }
            if let Some(Value::String(value)) = node.get("value")
                && !values.contains(value.as_str())
            {
                return Err(format!(
                    "select `{name}` starts with a value that is not an option"
                ));
            }
        }
        let bound = |key: &str| node.get(key).and_then(Value::as_f64);
        if let (Some(min), Some(max)) = (bound("min"), bound("max"))
            && min > max
        {
            return Err(format!("input `{name}` has min > max"));
        }
        Ok(())
    }
}

/// Checks a schema-valid `ui-tree`: node count and depth, condition depth, data keys, record
/// sources, forms, fields, lists and buttons (see the schema's description).
fn check_ui_tree(tree: &Value) -> Result<(), String> {
    let data = object(tree, "data")?;
    let records = data
        .values()
        .filter(|source| source.get("record").is_some());
    if records.count() > MAX_RECORD_SOURCES {
        return Err(format!("more than {MAX_RECORD_SOURCES} record sources"));
    }
    let mut walk = TreeWalk {
        data,
        count: 0,
        forms: 0,
        buttons: 0,
        triggers: BTreeSet::new(),
        form: None,
        in_list_item: false,
    };
    walk.visit(tree.get("root").unwrap_or(&Value::Null), 1)
}

/// A clone of a schema-valid value as `T`, with integral floats rewritten as integers.
fn typed<T: DeserializeOwned>(value: &Value) -> Result<T, String> {
    let mut value = value.clone();
    normalize_integers(&mut value);
    serde_json::from_value(value).map_err(|err| err.to_string())
}

/// Which document a panel belongs to.
#[derive(Clone, Copy, PartialEq, Eq)]
enum PanelKind {
    /// `slot-resolution`: `data` holds resource calls.
    Resolution,
    /// `slot-response` (and `submit-response`): `data` holds resource output and records.
    Response,
    /// `panel-resolution`: resource calls plus collections, checked against the tree's forms.
    Authoritative,
}

/// Checks one panel against its tree.
fn check_panel(panel: &Value, at: &str, kind: PanelKind) -> Result<(), String> {
    let tree = panel.get("tree").unwrap_or(&Value::Null);
    check_ui_tree(tree).map_err(|err| format!("{at}.tree: {err}"))?;
    let size = canonical_json(tree).map_err(|err| err.to_string())?.len();
    if size > MAX_UI_TREE_BYTES {
        return Err(format!(
            "{at}.tree is larger than {MAX_UI_TREE_BYTES} bytes"
        ));
    }
    let sources = object(tree, "data")?;
    let resources: BTreeMap<&String, &Value> = sources
        .iter()
        .filter(|(_, source)| source.get("resource").is_some())
        .collect();
    let records: BTreeMap<&String, &Value> = sources
        .iter()
        .filter_map(|(key, source)| Some((key, source.get("record")?)))
        .collect();
    let data = object(panel, "data")?;
    if kind == PanelKind::Response {
        if !sorted_keys(data).eq(sorted_keys(sources)) {
            return Err(format!("{at}.data keys differ from the tree's data keys"));
        }
        for (key, value) in data {
            if !records.contains_key(key) {
                if !value.is_object() {
                    return Err(format!("{at}.data.{key} is not a resource output object"));
                }
            } else if !value.is_null() {
                validate_schema(Document::FeatureRecord, value)
                    .and_then(|()| check_semantics(Document::FeatureRecord, value))
                    .map_err(|err| format!("{at}.data.{key} is not a record: {err}"))?;
            }
        }
        return Ok(());
    }
    if !sorted_keys(data).eq(resources.keys().copied()) {
        return Err(format!(
            "{at}.data keys differ from the tree's resource keys"
        ));
    }
    for (key, template) in &resources {
        let actual = data.get(*key).and_then(|request| request.get("resource"));
        if actual != template.get("resource") {
            return Err(format!(
                "{at}.data.{key} is not a call to the tree's resource"
            ));
        }
    }
    if kind == PanelKind::Resolution {
        return Ok(());
    }
    let collections = object(panel, "collections")?;
    let named: BTreeSet<&str> = records
        .values()
        .map(|locator| str_of(locator, "collection"))
        .collect();
    if !sorted_keys(collections).map(String::as_str).eq(named) {
        return Err(format!(
            "{at}.collections differ from the tree's record collections"
        ));
    }
    let tree: UiTree = typed(tree)?;
    let storage = FeatureStorage {
        protocol: crate::PROTOCOL_VERSION,
        collections: typed::<BTreeMap<String, CollectionDefinition>>(&Value::Object(
            collections.clone(),
        ))?,
    };
    if let Some(issue) = check_tree_storage(&tree, &storage).first() {
        return Err(format!("{at}: tree and collections differ: {issue}"));
    }
    Ok(())
}

/// Object keys in sorted order, whatever the map's own order (`preserve_order`).
fn sorted_keys(map: &Map<String, Value>) -> impl Iterator<Item = &String> {
    map.keys().collect::<BTreeSet<_>>().into_iter()
}

/// Panels in a slot resolution or slot response: unique (feature, panelId), each checked.
fn check_panels(document: &Value, kind: PanelKind) -> Result<(), String> {
    let mut seen = BTreeSet::new();
    for (index, panel) in array(document.get("panels")).iter().enumerate() {
        let feature = str_of(panel, "feature");
        let panel_id = str_of(panel, "panelId");
        if !seen.insert((feature, panel_id)) {
            return Err(format!(
                "panels[{index}]: duplicate panel {feature}/{panel_id}"
            ));
        }
        check_panel(panel, &format!("panels[{index}]"), kind)?;
    }
    Ok(())
}

/// The single `panel` of a panel resolution or submit response, when not null.
fn check_single_panel(document: &Value, kind: PanelKind) -> Result<(), String> {
    match document.get("panel") {
        Some(panel) if !panel.is_null() => check_panel(panel, "panel", kind),
        _ => Ok(()),
    }
}

/// Checks a schema-valid `feature-record`: `updatedAt` is not before `createdAt` (the fixed
/// timestamp format orders like its text) and the body is at most 64 KiB in canonical form.
fn check_feature_record(record: &Value) -> Result<(), String> {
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

fn check_local_installation_config(config: &Value) -> Result<(), String> {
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
    }
    Ok(())
}

fn object<'a>(value: &'a Value, key: &str) -> Result<&'a Map<String, Value>, String> {
    value
        .get(key)
        .and_then(Value::as_object)
        .ok_or_else(|| format!("missing object `{key}`"))
}

fn check_contract_bundle(bundle: &Value) -> Result<(), String> {
    let schemas = object(bundle, "schemas")?;
    let permissions = object(bundle, "permissions")?;
    let sections: [(&str, &[&str]); 5] = [
        ("slots", &["context"]),
        ("resources", &["input", "output"]),
        ("actions", &["input", "output"]),
        ("hooks", &["input"]),
        ("components", &["props"]),
    ];
    for (section, schema_fields) in sections {
        for (name, primitive) in object(bundle, section)? {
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
    Ok(())
}

fn check_feature_manifest(manifest: &Value) -> Result<(), String> {
    let requires = manifest
        .get("requires")
        .ok_or_else(|| "missing object `requires`".to_owned())?;
    let ui = object(manifest, "ui")?;
    let logic = object(manifest, "logic")?;
    if ui.is_empty() && logic.is_empty() {
        return Err("a feature needs at least one ui or logic entry".to_owned());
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
    Ok(())
}

/// Field types an index may name.
const INDEXABLE_TYPES: [&str; 3] = ["string", "integer", "boolean"];

/// Checks a schema-valid `feature-storage`: `required` names declared properties at every level,
/// and indexes name top-level scalar properties.
fn check_feature_storage(storage: &Value) -> Result<(), String> {
    for (name, collection) in object(storage, "collections")? {
        let record = collection.get("record").unwrap_or(&Value::Null);
        check_required_fields(record, &format!("collections.{name}.record"))?;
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
fn check_submit_problem(problem: &Value) -> Result<(), String> {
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
    check_single_panel(problem, PanelKind::Response)
}
