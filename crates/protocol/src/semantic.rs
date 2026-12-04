//! Cross-reference checks that JSON Schema cannot express. Run only on schema-valid values;
//! mirrored in `packages/protocol/src/semantic.ts`.

use std::collections::{BTreeMap, BTreeSet};

use serde::de::DeserializeOwned;
use serde_json::{Map, Value};

use crate::canonical::canonical_json;
use crate::checks;
use crate::compat::check_tree_storage;
use crate::documents::Document;
use crate::error::{ProtocolError, Stage};
use crate::normalize_integers;
use crate::sequence;
use crate::types::{
    CollectionDefinition, DEFAULT_QUERY_LIMIT, Expression, FeatureStorage, FormSubmit, TreeTrigger,
    UiTree,
};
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
        Document::SubmitResponse => check_submit_response(value),
        Document::SubmitProblem => check_submit_problem(value),
        Document::SourceBundle => checks::check_source_bundle(value),
        Document::ArtifactDescriptor => checks::check_artifact_descriptor(value),
        Document::BuildReport => checks::check_build_report(value),
        Document::InstallationSnapshot => checks::check_installation_snapshot(value),
        Document::InstallationIndex => checks::check_installation_index(value),
        Document::RuntimeAck => checks::check_runtime_ack(value),
        Document::RuntimeHealth => checks::check_runtime_health(value),
        Document::SignedEnvelope => checks::check_signed_envelope(value),
        Document::KeyCertificate => checks::check_key_certificate(value),
        Document::TrustRoot => checks::check_trust_root(value),
        Document::SigningKey => checks::check_signing_key(value),
        Document::RuntimeSyncResponse => checks::check_runtime_sync_response(value),
        Document::BuildLease => checks::check_build_lease(value),
        Document::BuildHeartbeatResponse => checks::check_build_heartbeat_response(value),
        Document::BuildCompleteRequest => checks::check_build_complete_request(value),
        Document::BuildStatus => checks::check_build_status(value),
        Document::InstallationState => checks::check_installation_state(value),
        Document::NavigationResolution => check_navigation_resolution(value),
        Document::PageResolution => check_page(value, PanelKind::Resolution),
        Document::PageResponse => check_page(value, PanelKind::Response),
        Document::CapabilityCatalog => check_capability_catalog(value),
        Document::GuardEnvelope
        | Document::GuardResult
        | Document::EvaluationOutcome
        | Document::JobBeforeCompleteInputV1
        | Document::SlotRequest
        | Document::SubmitRequest
        | Document::ActionAuditEvent
        | Document::SubmitAuditEvent
        | Document::KillSwitchPolicy
        | Document::PublicKey
        | Document::BuildLeaseRequest
        | Document::BuildHeartbeatRequest
        | Document::ContractRegistration
        | Document::DraftCreated
        | Document::BuildRequest
        | Document::BuildCreated
        | Document::ApproveRequest
        | Document::InstallationRequest
        | Document::InstallationChangeRequest
        | Document::NavigationRequest
        | Document::PageRequest
        | Document::PageSubmitRequest
        | Document::FeaturePlan => Ok(()),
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
            "link" => {
                if let Some(context) = node.get("context").and_then(Value::as_object) {
                    for value in context.values() {
                        self.check_expression(Some(value))?;
                    }
                }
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
        if submit.get("saveRecord").is_some() && submit.get("createRecord").is_some() {
            return Err(format!("form `{id}` both saves and creates a record"));
        }
        let set = submit
            .get("createRecord")
            .and_then(|create| create.get("set"))
            .and_then(Value::as_object);
        if let Some(field) = set
            .into_iter()
            .flat_map(Map::keys)
            .find(|field| fields.contains(field.as_str()))
        {
            return Err(format!(
                "form `{id}` sets `{field}`, which is also one of its fields"
            ));
        }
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
            check_form_binding(id, &fields, value)?;
        }
        if submit.get("steps").is_some() {
            sequence::check_form_steps(self.data, id, &fields, submit)?;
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

/// A `form.<field>` binding names a field of form `id`.
pub(crate) fn check_form_binding(
    id: &str,
    fields: &BTreeSet<String>,
    value: &Value,
) -> Result<(), String> {
    if let Some(field) = bind_path(Some(value)).and_then(|path| path.strip_prefix("form."))
        && !fields.contains(field)
    {
        return Err(format!(
            "form `{id}` binds `form.{field}`, which is not one of its fields"
        ));
    }
    Ok(())
}

/// Checks a schema-valid `ui-tree`: node count and depth, condition depth, data keys, record
/// sources, forms, fields, lists and buttons (see the schema's description).
fn check_ui_tree(tree: &Value) -> Result<(), String> {
    let data = object(tree, "data")?;
    let records = data
        .values()
        .filter(|source| source.get("record").is_some() || source.get("query").is_some());
    if records.count() > MAX_RECORD_SOURCES {
        return Err(format!(
            "more than {MAX_RECORD_SOURCES} record sources and queries"
        ));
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
    /// `slot-resolution`: resource calls, record reads, collections, forms and actions.
    Resolution,
    /// `slot-response` (and `submit-response`, `submit-problem`): resource output and records.
    Response,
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
    let records: BTreeMap<&String, &Value> = sources
        .iter()
        .filter_map(|(key, source)| Some((key, source.get("record")?)))
        .collect();
    let queries: BTreeMap<&String, &Value> = sources
        .iter()
        .filter_map(|(key, source)| Some((key, source.get("query")?)))
        .collect();
    let data = object(panel, "data")?;
    if !sorted_keys(data).eq(sorted_keys(sources)) {
        return Err(format!("{at}.data keys differ from the tree's data keys"));
    }
    match kind {
        PanelKind::Response => check_response_data(data, &records, &queries, at),
        PanelKind::Resolution => check_resolution(panel, tree, sources, &records, &queries, at),
    }
}

/// A query's `limit`, or the default when the tree sets none.
fn query_limit(query: &Value) -> u64 {
    query
        .get("limit")
        .and_then(Value::as_u64)
        .unwrap_or(u64::from(DEFAULT_QUERY_LIMIT))
}

/// A `feature-record` (schema and semantic checks).
fn check_record_value(value: &Value, at: &str) -> Result<(), String> {
    validate_schema(Document::FeatureRecord, value)
        .and_then(|()| check_semantics(Document::FeatureRecord, value))
        .map_err(|err| format!("{at} is not a record: {err}"))
}

/// `slot-response` data: an object per resource key, `null` or a `feature-record` per record key,
/// `{ items, truncated }` per query key.
fn check_response_data(
    data: &Map<String, Value>,
    records: &BTreeMap<&String, &Value>,
    queries: &BTreeMap<&String, &Value>,
    at: &str,
) -> Result<(), String> {
    for (key, value) in data {
        if let Some(query) = queries.get(key) {
            let result = value.as_object();
            let keys_match = result.is_some_and(|result| {
                sorted_keys(result)
                    .map(String::as_str)
                    .eq(["items", "truncated"])
            });
            let items = value.get("items").and_then(Value::as_array);
            let truncated = value.get("truncated").is_some_and(Value::is_boolean);
            let (true, Some(items), true) = (keys_match, items, truncated) else {
                return Err(format!(
                    "{at}.data.{key} is not a query result ({{ items, truncated }})"
                ));
            };
            if items.len() as u64 > query_limit(query) {
                return Err(format!(
                    "{at}.data.{key} has more items than the query's limit"
                ));
            }
            for (index, item) in items.iter().enumerate() {
                check_record_value(item, &format!("{at}.data.{key}.items[{index}]"))?;
            }
        } else if !records.contains_key(key) {
            if !value.is_object() {
                return Err(format!("{at}.data.{key} is not a resource output object"));
            }
        } else if !value.is_null() {
            check_record_value(value, &format!("{at}.data.{key}"))?;
        }
    }
    Ok(())
}

/// An optional object member of a resolved panel (omitted when empty).
fn optional_object(value: &Value, key: &str) -> Map<String, Value> {
    value
        .get(key)
        .and_then(Value::as_object)
        .cloned()
        .unwrap_or_default()
}

/// `slot-resolution` panel: requests match the tree's sources; `collections`, `forms` and
/// `actions` are exactly what the tree uses.
fn check_resolution(
    panel: &Value,
    tree: &Value,
    sources: &Map<String, Value>,
    records: &BTreeMap<&String, &Value>,
    queries: &BTreeMap<&String, &Value>,
    at: &str,
) -> Result<(), String> {
    let data = object(panel, "data")?;
    for (key, source) in sources {
        let request = data.get(key).unwrap_or(&Value::Null);
        if let Some(template) = source.get("query") {
            let Some(query) = request.get("query") else {
                return Err(format!("{at}.data.{key} is not a query"));
            };
            if query.get("collection") != template.get("collection") {
                return Err(format!(
                    "{at}.data.{key} queries another collection than the tree's"
                ));
            }
            if query.get("limit").and_then(Value::as_u64) != Some(query_limit(template)) {
                return Err(format!("{at}.data.{key} changes the tree's query limit"));
            }
            let empty = Map::new();
            let filter = template
                .get("where")
                .and_then(Value::as_object)
                .unwrap_or(&empty);
            let resolved = query
                .get("where")
                .and_then(Value::as_object)
                .unwrap_or(&empty);
            if !sorted_keys(resolved).eq(sorted_keys(filter)) {
                return Err(format!(
                    "{at}.data.{key}.where fields differ from the tree's"
                ));
            }
            for (field, value) in filter {
                if bind_path(Some(value)).is_none()
                    && !resolved
                        .get(field)
                        .is_some_and(|resolved| same_json(resolved, value))
                {
                    return Err(format!(
                        "{at}.data.{key}.where.{field} changes the tree's literal"
                    ));
                }
            }
        } else if let Some(locator) = source.get("record") {
            let Some(record) = request.get("record") else {
                return Err(format!("{at}.data.{key} is not a record read"));
            };
            if record.get("collection") != locator.get("collection") {
                return Err(format!(
                    "{at}.data.{key} reads another collection than the tree's"
                ));
            }
            if let Some(id @ Value::String(_)) = locator.get("id")
                && record.get("id") != Some(id)
            {
                return Err(format!(
                    "{at}.data.{key} changes the tree's literal record id"
                ));
            }
        } else if request.get("resource") != source.get("resource") {
            return Err(format!(
                "{at}.data.{key} is not a call to the tree's resource"
            ));
        }
    }

    let collections = optional_object(panel, "collections");
    let typed_tree: UiTree = typed(tree)?;
    let triggers = typed_tree.triggers();
    let mut named: BTreeSet<&str> = records
        .values()
        .chain(queries.values())
        .map(|source| str_of(source, "collection"))
        .collect();
    for trigger in &triggers {
        if let TreeTrigger::Form { submit, .. } = trigger
            && let Some(create) = &submit.create_record
        {
            named.insert(create.collection.as_str());
        }
    }
    if !sorted_keys(&collections).map(String::as_str).eq(named) {
        return Err(format!(
            "{at}.collections differ from the tree's record collections"
        ));
    }
    let storage = FeatureStorage {
        protocol: crate::PROTOCOL_VERSION,
        collections: typed::<BTreeMap<String, CollectionDefinition>>(&Value::Object(collections))?,
    };
    if let Some(issue) = check_tree_storage(&typed_tree, &storage).first() {
        return Err(format!("{at}: tree and collections differ: {issue}"));
    }

    let forms = optional_object(panel, "forms");
    let tree_forms: BTreeMap<&str, &FormSubmit> = triggers
        .iter()
        .filter_map(|trigger| match trigger {
            TreeTrigger::Form { id, submit } => Some((*id, *submit)),
            TreeTrigger::Button { .. } => None,
        })
        .collect();
    if !sorted_keys(&forms)
        .map(String::as_str)
        .eq(tree_forms.keys().copied())
    {
        return Err(format!("{at}.forms differ from the tree's forms"));
    }
    for (id, submit) in &tree_forms {
        let resolved = forms.get(*id).unwrap_or(&Value::Null);
        let saved = resolved.get("saveRecord");
        match (&submit.save_record, saved) {
            (None, None) => {}
            (Some(locator), Some(saved)) => {
                let locator = serde_json::to_value(locator).map_err(|err| err.to_string())?;
                let read = records
                    .iter()
                    .find(|(_, source)| same_json(source, &locator))
                    .and_then(|(key, _)| data.get(*key))
                    .and_then(|request| request.get("record"));
                if !read.is_some_and(|read| same_json(read, saved)) {
                    return Err(format!(
                        "{at}.forms.{id}.saveRecord is not the record its source reads"
                    ));
                }
            }
            _ => {
                return Err(format!(
                    "{at}.forms.{id}.saveRecord differs from the tree's form"
                ));
            }
        }
        match (&submit.create_record, resolved.get("createRecord")) {
            (None, None) => {}
            (Some(create), Some(created)) => {
                if created.get("collection").and_then(Value::as_str)
                    != Some(create.collection.as_str())
                {
                    return Err(format!(
                        "{at}.forms.{id}.createRecord creates in another collection"
                    ));
                }
                let empty = Map::new();
                let values = created
                    .get("set")
                    .and_then(Value::as_object)
                    .unwrap_or(&empty);
                let set = create.set.clone().unwrap_or_default();
                if !sorted_keys(values)
                    .map(String::as_str)
                    .eq(set.keys().map(String::as_str))
                {
                    return Err(format!(
                        "{at}.forms.{id}.createRecord.set fields differ from the tree's"
                    ));
                }
                for (field, expression) in &set {
                    if let Expression::Literal(literal) = expression {
                        let literal =
                            serde_json::to_value(literal).map_err(|err| err.to_string())?;
                        if !values
                            .get(field)
                            .is_some_and(|value| same_json(value, &literal))
                        {
                            return Err(format!(
                                "{at}.forms.{id}.createRecord.set.{field} changes the tree's literal"
                            ));
                        }
                    }
                }
            }
            _ => {
                return Err(format!(
                    "{at}.forms.{id}.createRecord differs from the tree's form"
                ));
            }
        }
        let action = submit.then_action.as_ref().map(|a| a.name.as_str());
        if resolved.get("thenAction").and_then(Value::as_str) != action {
            return Err(format!(
                "{at}.forms.{id}.thenAction differs from the tree's form"
            ));
        }
        sequence::check_resolved_steps(
            submit,
            resolved,
            records,
            data,
            &format!("{at}.forms.{id}"),
        )?;
    }

    let actions = optional_object(panel, "actions");
    let triggered: BTreeSet<&str> = triggers.iter().flat_map(TreeTrigger::actions).collect();
    if !sorted_keys(&actions).map(String::as_str).eq(triggered) {
        return Err(format!(
            "{at}.actions differ from the actions the tree triggers"
        ));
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

fn object<'a>(value: &'a Value, key: &str) -> Result<&'a Map<String, Value>, String> {
    value
        .get(key)
        .and_then(Value::as_object)
        .ok_or_else(|| format!("missing object `{key}`"))
}

fn check_contract_bundle(bundle: &Value) -> Result<(), String> {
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
    Ok(())
}

fn check_feature_manifest(manifest: &Value) -> Result<(), String> {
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
    Ok(())
}

/// Navigation entries: unique (feature, page) and unique slugs.
fn check_navigation_resolution(document: &Value) -> Result<(), String> {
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

/// The panel of a page resolution or page response, when there is a page.
fn check_page(document: &Value, kind: PanelKind) -> Result<(), String> {
    match document.get("page").and_then(|page| page.get("panel")) {
        Some(panel) => check_panel(panel, "page.panel", kind),
        None => Ok(()),
    }
}

/// Checks a schema-valid `capability-catalog`: keys are `<kind>:<name>` of their capability,
/// schema references resolve in `schemas`, and relationship targets and diagnostic subjects are
/// capabilities of the catalog.
fn check_capability_catalog(catalog: &Value) -> Result<(), String> {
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
    for surface in surfaces.into_iter().flat_map(Map::keys) {
        if !capabilities.contains_key(&format!("pageSurface:{surface}")) {
            return Err(format!(
                "storage.surfaces.{surface} is not a page surface capability"
            ));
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
    sequence::check_problem_steps(problem, code)?;
    check_single_panel(problem, PanelKind::Response)
}

/// Checks a schema-valid `submit-response`: a sequence's steps all succeeded, and the panel.
fn check_submit_response(response: &Value) -> Result<(), String> {
    sequence::check_response_steps(response)?;
    check_single_panel(response, PanelKind::Response)
}
