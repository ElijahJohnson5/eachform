//! What a page tree reads, writes and triggers (its semantic signature), the record fields it
//! shows or edits, and the labels it shows. Two trees with the same signature differ only in
//! presentation.

use std::collections::{BTreeMap, BTreeSet};

use serde_json::{Value, json};

use super::ChangeFactsError;
use crate::canonical::canonical_json;
use crate::sequence::SubmitStep;
use crate::types::{RecordOperation, TreeTrigger, UiTree};

/// What one page tree reads, writes and triggers.
#[derive(Debug, Default, Clone, PartialEq, Eq)]
pub(super) struct Signature {
    /// Host resource calls, as canonical `{resource, input}`, per resource name.
    pub reads: BTreeMap<String, BTreeSet<String>>,
    /// Host action uses (action steps, `thenAction`s, buttons), canonical, per action name.
    pub actions: BTreeMap<String, BTreeSet<String>>,
    /// Transition steps, canonical, per collection.
    pub transitions: BTreeMap<String, BTreeSet<String>>,
    /// Record operations per collection.
    pub operations: BTreeMap<String, BTreeSet<RecordOperation>>,
    /// Record fields shown or edited, as (collection, field).
    pub fields: BTreeSet<(String, String)>,
}

fn canonical(value: &impl serde::Serialize) -> Result<String, ChangeFactsError> {
    let bytes = canonical_json(value).map_err(|err| ChangeFactsError::new(err.to_string()))?;
    String::from_utf8(bytes).map_err(|err| ChangeFactsError::new(err.to_string()))
}

/// Parses a stored page tree.
pub(super) fn parse_tree(page: &str, tree: &Value) -> Result<UiTree, ChangeFactsError> {
    serde_json::from_value(tree.clone())
        .map_err(|err| ChangeFactsError::new(format!("page {page}: not a UI tree: {err}")))
}

/// The signature of one page tree (`raw` is the same tree as stored).
pub(super) fn signature(tree: &UiTree, raw: &Value) -> Result<Signature, ChangeFactsError> {
    let mut out = Signature::default();
    for request in tree.data.values() {
        out.reads
            .entry(request.resource.clone())
            .or_default()
            .insert(canonical(request)?);
    }
    let mut operate = |collection: &str, operation: RecordOperation| {
        out.operations
            .entry(collection.to_owned())
            .or_default()
            .insert(operation);
    };
    for locator in tree.records.values() {
        operate(&locator.collection, RecordOperation::Read);
    }
    for query in tree.queries.values() {
        operate(&query.collection, RecordOperation::List);
        // An aggregate (ADR-0036) shows numbers over these fields: a schema change to one of
        // them is attributed like a change to a shown field.
        for measure in query.aggregate.iter().flat_map(BTreeMap::values) {
            let fields = measure.filter.iter().flat_map(BTreeMap::keys);
            for field in fields.chain(&measure.field).chain(&measure.group_by) {
                out.fields.insert((query.collection.clone(), field.clone()));
            }
        }
    }
    // (is an action, action name or collection, canonical use)
    let mut uses: Vec<(bool, String, String)> = Vec::new();
    for trigger in tree.triggers() {
        match trigger {
            TreeTrigger::Form { submit, .. } => {
                if let Some(target) = &submit.save_record {
                    operate(&target.collection, RecordOperation::Update);
                }
                if let Some(create) = &submit.create_record {
                    operate(&create.collection, RecordOperation::Create);
                }
                if let Some(then) = &submit.then_action {
                    uses.push((true, then.name.clone(), canonical(then)?));
                }
                for step in submit.steps.iter().flatten() {
                    match step {
                        SubmitStep::Transition(transition) => {
                            let record = &transition.transition.record;
                            let collection = tree
                                .records
                                .get(record)
                                .map(|locator| locator.collection.clone())
                                .ok_or_else(|| {
                                    ChangeFactsError::new(format!(
                                        "a transition names `{record}`, which the tree does not read"
                                    ))
                                })?;
                            operate(&collection, RecordOperation::Transition);
                            uses.push((false, collection, canonical(transition)?));
                        }
                        SubmitStep::Action(action) => {
                            uses.push((true, action.action.name.clone(), canonical(action)?));
                        }
                    }
                }
            }
            TreeTrigger::Button { action, input, .. } => {
                let button = json!({ "action": action, "input": input });
                uses.push((true, action.to_owned(), canonical(&button)?));
            }
        }
    }
    for (is_action, key, value) in uses {
        let map = if is_action {
            &mut out.actions
        } else {
            &mut out.transitions
        };
        map.entry(key).or_default().insert(value);
    }
    let records: BTreeMap<&str, &str> = tree
        .records
        .iter()
        .map(|(key, locator)| (key.as_str(), locator.collection.as_str()))
        .collect();
    let queries: BTreeMap<&str, &str> = tree
        .queries
        .iter()
        .map(|(key, query)| (key.as_str(), query.collection.as_str()))
        .collect();
    let scope = Scope {
        records: &records,
        queries: &queries,
    };
    scope.fields(&raw["root"], None, None, &mut out.fields);
    Ok(out)
}

/// Data keys of a tree's record reads and queries, by collection.
struct Scope<'a> {
    records: &'a BTreeMap<&'a str, &'a str>,
    queries: &'a BTreeMap<&'a str, &'a str>,
}

impl Scope<'_> {
    /// Collects the (collection, field) pairs a node shows or edits: bindings to a record read's
    /// body (`data.<key>.body.<field>`), to a queried record's body inside its list
    /// (`item.body.<field>`), and the controls of a form that saves or creates a record.
    fn fields(
        &self,
        node: &Value,
        item: Option<&str>,
        form: Option<&str>,
        out: &mut BTreeSet<(String, String)>,
    ) {
        let Some(members) = node.as_object() else {
            if let Some(items) = node.as_array() {
                for child in items {
                    self.fields(child, item, form, out);
                }
            }
            return;
        };
        if let Some(path) = members.get("bind").and_then(Value::as_str) {
            self.bound_field(path, item, out);
            return;
        }
        let kind = members.get("type").and_then(Value::as_str);
        let form = match kind {
            Some("form") => written_collection(&node["submit"]),
            _ => form,
        };
        if let (Some("input" | "select" | "checkbox"), Some(collection), Some(name)) =
            (kind, form, members.get("name").and_then(Value::as_str))
        {
            out.insert((collection.to_owned(), name.to_owned()));
        }
        for (key, value) in members {
            if kind == Some("list") && key == "item" {
                let items = node["items"]["bind"].as_str().unwrap_or_default();
                let listed = items
                    .strip_prefix("data.")
                    .and_then(|rest| rest.strip_suffix(".items"))
                    .and_then(|key| self.queries.get(key).copied());
                self.fields(value, listed, form, out);
            } else if key != "submit" {
                self.fields(value, item, form, out);
            }
        }
    }

    fn bound_field(&self, path: &str, item: Option<&str>, out: &mut BTreeSet<(String, String)>) {
        let segments: Vec<&str> = path.split('.').collect();
        match segments.as_slice() {
            ["data", key, "body", field, ..] => {
                if let Some(collection) = self.records.get(key) {
                    out.insert(((*collection).to_owned(), (*field).to_owned()));
                }
            }
            ["item", "body", field, ..] => {
                if let Some(collection) = item {
                    out.insert((collection.to_owned(), (*field).to_owned()));
                }
            }
            _ => {}
        }
    }
}

/// The collection a form's submit saves or creates.
fn written_collection(submit: &Value) -> Option<&str> {
    submit["saveRecord"]["collection"]
        .as_str()
        .or_else(|| submit["createRecord"]["collection"].as_str())
}

/// The labels a page shows: key-value labels, texts, control, link and button labels and submit
/// labels, deduplicated, in tree order.
pub(super) fn labels(node: &Value) -> Vec<String> {
    let mut out = Vec::new();
    collect_labels(node, &mut out);
    out
}

fn collect_labels(node: &Value, out: &mut Vec<String>) {
    let mut push = |label: Option<&str>| {
        if let Some(label) = label
            && !out.iter().any(|seen| seen == label)
        {
            out.push(label.to_owned());
        }
    };
    match node["type"].as_str() {
        Some("keyValue") => {
            for item in node["items"].as_array().into_iter().flatten() {
                push(item["label"].as_str());
            }
        }
        Some("text") => push(node["value"].as_str()),
        Some("input" | "select" | "checkbox" | "link" | "button") => push(node["label"].as_str()),
        Some("summary") => {
            let tiles = node["tiles"].as_array().into_iter().flatten();
            for item in tiles.chain(node["groups"].as_array().into_iter().flatten()) {
                push(item["label"].as_str());
                push(item["link"]["label"].as_str());
            }
        }
        _ => {}
    }
    for child in node["children"].as_array().into_iter().flatten() {
        collect_labels(child, out);
    }
    if let Some(label) = node["submitLabel"].as_str()
        && !out.iter().any(|seen| seen == label)
    {
        out.push(label.to_owned());
    }
    for key in ["item", "then", "else"] {
        if node[key].is_object() {
            collect_labels(&node[key], out);
        }
    }
}
