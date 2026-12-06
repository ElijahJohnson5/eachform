//! Panel checks for slot and page resolutions and responses: requests and data match the tree.

use std::collections::{BTreeMap, BTreeSet};

use serde_json::{Map, Value};

use super::summary;
use super::tree::check_ui_tree;
use super::{
    MAX_UI_TREE_BYTES, array, bind_path, check_semantics, object, same_json, str_of, typed,
};
use crate::canonical::canonical_json;
use crate::compat::check_tree_storage;
use crate::documents::Document;
use crate::sequence;
use crate::types::{
    CollectionDefinition, DEFAULT_QUERY_LIMIT, Expression, FeatureStorage, FormSubmit, TreeTrigger,
    UiTree,
};
use crate::validate::validate_schema;

/// Which document a panel belongs to.
#[derive(Clone, Copy, PartialEq, Eq)]
pub(super) enum PanelKind {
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
    if let Some(now) = panel.get("now")
        && !now
            .get("today")
            .and_then(Value::as_str)
            .is_some_and(crate::utc::is_calendar_date)
    {
        return Err(format!("{at}.now.today is not a calendar date"));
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
        PanelKind::Response => {
            check_response_data(data, &records, &queries, at)?;
            super::board::check_panel_boards(panel, tree).map_err(|err| format!("{at}: {err}"))
        }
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
        if let Some(measures) = queries
            .get(key)
            .and_then(|query| query.get("aggregate"))
            .and_then(Value::as_object)
        {
            summary::check_aggregate_result(measures, value, &format!("{at}.data.{key}"))?;
        } else if let Some(query) = queries.get(key) {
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
pub(super) fn check_panels(document: &Value, kind: PanelKind) -> Result<(), String> {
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
pub(super) fn check_single_panel(document: &Value, kind: PanelKind) -> Result<(), String> {
    match document.get("panel") {
        Some(panel) if !panel.is_null() => check_panel(panel, "panel", kind),
        _ => Ok(()),
    }
}
/// The panel of a page resolution or page response, when there is a page.
pub(super) fn check_page(document: &Value, kind: PanelKind) -> Result<(), String> {
    let Some(page) = document.get("page") else {
        return Ok(());
    };
    check_page_trail(page)?;
    match page.get("panel") {
        Some(panel) => check_panel(panel, "page.panel", kind),
        None => Ok(()),
    }
}

/// A page's place among its feature's pages (ADR-0039): following `parents` up from the page
/// gives exactly `trail`, and the top of the trail has no parent.
fn check_page_trail(page: &Value) -> Result<(), String> {
    let parents = page.get("parents").and_then(Value::as_object);
    let parent_of = |slug: &str| {
        parents
            .and_then(|parents| parents.get(slug))
            .and_then(Value::as_str)
    };
    let trail: Vec<&str> = array(page.get("trail"))
        .iter()
        .map(|item| str_of(item, "slug"))
        .collect();
    let mut up = str_of(page, "slug");
    for expected in trail.iter().rev() {
        if parent_of(up) != Some(*expected) {
            return Err(format!(
                "page.trail does not follow page.parents above `{up}`"
            ));
        }
        up = expected;
    }
    if let Some(above) = parent_of(up) {
        return Err(format!(
            "page.trail leaves out `{above}`, the parent of `{up}`"
        ));
    }
    Ok(())
}
