//! What a revision proposes, and what it changes against the tenant's active revision, as
//! structured facts for Studio to phrase in product language (ADR-0020). Derived only from the
//! built artifact, the environment's active contract and the proposed grants; effective access is
//! still decided by the host on every request, which the review says (`hostDecides`).

use std::collections::{BTreeMap, BTreeSet};

use serde::Serialize;
use serde_json::{Value, json};

use crate::actions::page_returns;
use crate::actions::revision_contents::{RevisionContents, RevisionPage};
use crate::actions::unreachable_ui::{self, Labels, RecordNeeds, UnreachableUi};
use crate::support::names::{CollectionOperations, Names};

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PageFacts {
    pub id: String,
    pub slug: String,
    pub title: String,
    pub navigation: Option<String>,
    /// Host roles the page is meant for (narrows only; the host's own rule still applies).
    pub audience: Option<Vec<String>>,
    /// The labels the page shows (columns, fields, links), in tree order.
    pub labels: Vec<String>,
    /// The page it sits under (ADR-0039), by page id.
    pub parent: Option<String>,
    /// Where its forms go after saving (ADR-0039), in tree order.
    pub returns: Vec<Value>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CollectionFacts {
    pub name: String,
    pub description: Option<String>,
    pub version: u64,
    /// The host access class and its anchor field (`job-anchored` on `jobId`).
    pub access_class: Option<String>,
    pub anchor: Option<String>,
    pub fields: Vec<String>,
    pub operations: Names,
    /// The values of each choice field (a string `enum`), in declared order (ADR-0035).
    #[serde(skip_serializing_if = "BTreeMap::is_empty")]
    pub choices: BTreeMap<String, Vec<String>>,
}

/// How a form shows a choice field: its label and each value's label.
#[derive(Debug, Default)]
pub struct ChoiceLabels {
    pub label: String,
    pub values: BTreeMap<String, String>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PermissionFacts {
    pub name: String,
    pub description: Option<String>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Review {
    pub version: String,
    pub description: Option<String>,
    pub pages: Vec<PageFacts>,
    pub collections: Vec<CollectionFacts>,
    pub permissions: Vec<PermissionFacts>,
    pub resources: Vec<String>,
    pub actions: Vec<String>,
    /// Who finally sees and edits what is not in the artifact's metadata: the host decides it
    /// on every request (its feature-page rule, roles and record access classes).
    pub host_decides: bool,
    /// UI the runtime would always withhold once published (`unreachable_ui`): a publication
    /// grants exactly what the revision requests, so only a permission the revision does not
    /// request, against the active contract, can leave one unseen.
    pub unreachable: Vec<UnreachableUi>,
    /// Choice fields as the revision's forms show them, by field name (to phrase new choices).
    #[serde(skip)]
    pub choice_labels: BTreeMap<String, ChoiceLabels>,
}

/// One difference against the active revision.
#[derive(Debug, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct Change {
    pub kind: &'static str,
    pub subject: String,
    pub before: Value,
    pub after: Value,
}

pub fn review(contents: &RevisionContents, operations: &CollectionOperations, contract: Option<&Value>) -> Review {
    let manifest = &contents.manifest;
    let permissions = manifest
        .permissions
        .iter()
        .map(|name| PermissionFacts {
            name: name.clone(),
            description: contract
                .and_then(|bundle| bundle["permissions"][name]["description"].as_str())
                .map(str::to_owned),
        })
        .collect();
    Review {
        version: manifest.version.clone(),
        description: manifest.description.clone(),
        pages: contents.pages.iter().map(page_facts).collect(),
        collections: collection_facts(contents, operations),
        permissions,
        resources: manifest.requires.resources.keys().cloned().collect(),
        actions: manifest.requires.actions.keys().cloned().collect(),
        host_decides: true,
        unreachable: contract
            .and_then(|bundle| serde_json::from_value(bundle.clone()).ok())
            .map(|bundle| {
                let granted = Names::new(manifest.permissions.iter().cloned());
                unreachable_ui::findings(
                    &manifest.id,
                    manifest,
                    &bundle,
                    &granted,
                    &Labels::new(),
                    &RecordNeeds::default(),
                )
            })
            .unwrap_or_default(),
        choice_labels: contents.pages.iter().fold(BTreeMap::new(), |mut labels, page| {
            collect_choice_labels(&page.tree["root"], &mut labels);
            labels
        }),
    }
}

fn page_facts(page: &RevisionPage) -> PageFacts {
    let mut labels = Vec::new();
    collect_labels(&page.tree["root"], &mut labels);
    PageFacts {
        id: page.id.clone(),
        slug: page.page.slug.clone(),
        title: page.page.title.clone(),
        navigation: page.page.navigation.as_ref().map(|entry| entry.label.clone()),
        audience: page.page.audience.as_ref().map(|audience| audience.roles.clone()),
        labels,
        parent: page.page.parent.clone(),
        returns: page_returns::form_returns(&page.tree),
    }
}

fn collection_facts(contents: &RevisionContents, operations: &CollectionOperations) -> Vec<CollectionFacts> {
    let Some(storage) = &contents.storage else {
        return Vec::new();
    };
    storage
        .collections
        .iter()
        .map(|(name, collection)| {
            let access = serde_json::to_value(&collection.access).unwrap_or(Value::Null);
            CollectionFacts {
                name: name.clone(),
                description: collection.description.clone(),
                version: collection.version,
                access_class: access["class"].as_str().map(str::to_owned),
                anchor: access["anchor"].as_str().map(str::to_owned),
                fields: collection.record.properties.keys().cloned().collect(),
                operations: operations.0.get(name).cloned().unwrap_or_default(),
                choices: choices_of(contents.storage_document.as_ref(), name),
            }
        })
        .collect()
}

/// The choice fields of collection `name` in a storage document: field → values in order.
fn choices_of(storage: Option<&Value>, name: &str) -> BTreeMap<String, Vec<String>> {
    let Some(properties) = storage.and_then(|doc| doc["collections"][name]["record"]["properties"].as_object()) else {
        return BTreeMap::new();
    };
    properties
        .iter()
        .filter_map(|(field, schema)| {
            let values = schema["enum"].as_array()?;
            Some((
                field.clone(),
                values.iter().filter_map(Value::as_str).map(str::to_owned).collect(),
            ))
        })
        .collect()
}

/// The select fields of a tree: field name → its label and its options' labels (first wins).
fn collect_choice_labels(node: &Value, out: &mut BTreeMap<String, ChoiceLabels>) {
    if node["type"].as_str() == Some("select")
        && let (Some(name), Some(label)) = (node["name"].as_str(), node["label"].as_str())
        && !out.contains_key(name)
    {
        let values = node["options"]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(|option| {
                Some((
                    option["value"].as_str()?.to_owned(),
                    option["label"].as_str()?.to_owned(),
                ))
            })
            .collect();
        out.insert(
            name.to_owned(),
            ChoiceLabels {
                label: label.to_owned(),
                values,
            },
        );
    }
    for child in node["children"].as_array().into_iter().flatten() {
        collect_choice_labels(child, out);
    }
    for key in ["item", "then", "else"] {
        if node[key].is_object() {
            collect_choice_labels(&node[key], out);
        }
    }
}

/// The choices `candidate` adds to choice fields `active` already had, as forms name them:
/// `[{field, values}]` (ADR-0035: additive, so a published field may gain them).
fn added_choices(
    active: &CollectionFacts,
    candidate: &CollectionFacts,
    labels: &BTreeMap<String, ChoiceLabels>,
) -> Vec<Value> {
    candidate
        .choices
        .iter()
        .filter_map(|(field, values)| {
            let before = active.choices.get(field)?;
            let shown = labels.get(field);
            let added: Vec<&str> = values
                .iter()
                .filter(|value| !before.contains(value))
                .map(|value| shown.and_then(|s| s.values.get(value)).unwrap_or(value).as_str())
                .collect();
            (!added.is_empty())
                .then(|| json!({ "field": shown.map_or(field.as_str(), |s| s.label.as_str()), "values": added }))
        })
        .collect()
}

/// Labels a page shows: key-value labels, texts, field labels, link labels, a summary's tile,
/// tile-link and breakdown labels (ADR-0036) and a board's column, card field and card link
/// labels (ADR-0038), deduplicated.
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
        Some(
            "input" | "select" | "checkbox" | "link" | "dateInput" | "dateTimeInput" | "moneyInput" | "textArea"
            | "referenceSelect",
        ) => push(node["label"].as_str()),
        Some("board") => {
            for column in node["columns"].as_array().into_iter().flatten() {
                push(column["label"].as_str());
            }
            for item in node["fields"].as_array().into_iter().flatten() {
                push(item["label"].as_str());
            }
            for link in node["links"].as_array().into_iter().flatten() {
                push(link["label"].as_str());
            }
        }
        Some("summary") => {
            for tile in node["tiles"].as_array().into_iter().flatten() {
                push(tile["label"].as_str());
                push(tile["link"]["label"].as_str());
            }
            for group in node["groups"].as_array().into_iter().flatten() {
                push(group["label"].as_str());
            }
        }
        _ => {}
    }
    for key in ["children"] {
        for child in node[key].as_array().into_iter().flatten() {
            collect_labels(child, out);
        }
    }
    for key in ["item", "then", "else"] {
        if node[key].is_object() {
            collect_labels(&node[key], out);
        }
    }
}

/// What `candidate` changes against `active` (`None`: nothing installed yet, everything is new).
pub fn changes(active: Option<&Review>, candidate: &Review) -> Vec<Change> {
    let mut out = Vec::new();
    let change = |kind: &'static str, subject: &str, before: Value, after: Value| Change {
        kind,
        subject: subject.to_owned(),
        before,
        after,
    };
    let Some(active) = active else {
        for page in &candidate.pages {
            out.push(change("page_added", &page.id, Value::Null, json!(page.title)));
        }
        for collection in &candidate.collections {
            out.push(change(
                "collection_added",
                &collection.name,
                Value::Null,
                json!(collection.version),
            ));
        }
        return out;
    };
    if active.version != candidate.version {
        out.push(change("version", "", json!(active.version), json!(candidate.version)));
    }
    let before: BTreeMap<&str, &PageFacts> = active.pages.iter().map(|p| (p.id.as_str(), p)).collect();
    let after: BTreeMap<&str, &PageFacts> = candidate.pages.iter().map(|p| (p.id.as_str(), p)).collect();
    for (id, page) in &after {
        let Some(old) = before.get(id) else {
            out.push(change("page_added", id, Value::Null, json!(page.title)));
            continue;
        };
        if old.title != page.title {
            out.push(change("page_title", id, json!(old.title), json!(page.title)));
        }
        if old.navigation != page.navigation {
            out.push(change("navigation", id, json!(old.navigation), json!(page.navigation)));
        }
        if old.audience != page.audience {
            out.push(change("audience", id, json!(old.audience), json!(page.audience)));
        }
        if old.parent != page.parent {
            out.push(change("page_parent", id, json!(old.parent), json!(page.parent)));
        }
        if old.returns != page.returns {
            out.push(change("page_done", id, json!(old.returns), json!(page.returns)));
        }
        let old_labels: BTreeSet<&String> = old.labels.iter().collect();
        let new_labels: BTreeSet<&String> = page.labels.iter().collect();
        if old_labels != new_labels {
            let added: Vec<&&String> = new_labels.difference(&old_labels).collect();
            let removed: Vec<&&String> = old_labels.difference(&new_labels).collect();
            out.push(change("page_content", id, json!(removed), json!(added)));
        }
    }
    for (id, page) in &before {
        if !after.contains_key(id) {
            out.push(change("page_removed", id, json!(page.title), Value::Null));
        }
    }
    let old_collections: BTreeMap<&str, &CollectionFacts> =
        active.collections.iter().map(|c| (c.name.as_str(), c)).collect();
    for collection in &candidate.collections {
        match old_collections.get(collection.name.as_str()) {
            None => out.push(change(
                "collection_added",
                &collection.name,
                Value::Null,
                json!(collection.version),
            )),
            Some(old) => {
                if old.fields != collection.fields || old.version != collection.version {
                    let added: Vec<&String> = collection.fields.iter().filter(|f| !old.fields.contains(f)).collect();
                    let removed: Vec<&String> = old.fields.iter().filter(|f| !collection.fields.contains(f)).collect();
                    let choices = added_choices(old, collection, &candidate.choice_labels);
                    let after = if choices.is_empty() {
                        json!({ "version": collection.version, "added": added })
                    } else {
                        json!({ "version": collection.version, "added": added, "choices": choices })
                    };
                    out.push(change(
                        "collection_fields",
                        &collection.name,
                        json!({ "version": old.version, "removed": removed }),
                        after,
                    ));
                }
                if old.operations != collection.operations {
                    out.push(change(
                        "operations",
                        &collection.name,
                        json!(old.operations),
                        json!(collection.operations),
                    ));
                }
            }
        }
    }
    for old in &active.collections {
        if !candidate.collections.iter().any(|c| c.name == old.name) {
            out.push(change("collection_removed", &old.name, json!(old.version), Value::Null));
        }
    }
    let old_permissions: BTreeSet<&str> = active.permissions.iter().map(|p| p.name.as_str()).collect();
    let new_permissions: BTreeSet<&str> = candidate.permissions.iter().map(|p| p.name.as_str()).collect();
    for added in new_permissions.difference(&old_permissions) {
        out.push(change("permission_added", added, Value::Null, json!(added)));
    }
    for removed in old_permissions.difference(&new_permissions) {
        out.push(change("permission_removed", removed, json!(removed), Value::Null));
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    fn facts(choices: &[&str]) -> CollectionFacts {
        CollectionFacts {
            name: "jobTasks".to_owned(),
            description: None,
            version: 1,
            access_class: None,
            anchor: None,
            fields: vec!["priority".to_owned()],
            operations: Names::default(),
            choices: BTreeMap::from([(
                "priority".to_owned(),
                choices.iter().map(|value| (*value).to_owned()).collect(),
            )]),
        }
    }

    #[test]
    fn new_choices_are_named_as_the_forms_show_them() {
        let storage = json!({ "collections": { "jobTasks": { "record": { "properties": {
            "title": { "type": "string" },
            "priority": { "type": "string", "enum": ["low", "high", "urgent"] },
        } } } } });
        let choices = choices_of(Some(&storage), "jobTasks");
        assert_eq!(choices.keys().collect::<Vec<_>>(), ["priority"]);

        let tree = json!({ "type": "stack", "children": [{ "type": "form", "children": [{
            "type": "select", "name": "priority", "label": "Priority",
            "options": [{ "value": "low", "label": "Low" }, { "value": "urgent", "label": "Urgent" }],
        }] }] });
        let mut labels = BTreeMap::new();
        collect_choice_labels(&tree, &mut labels);

        let added = added_choices(&facts(&["low", "high"]), &facts(&["low", "high", "urgent"]), &labels);
        assert_eq!(added, [json!({ "field": "Priority", "values": ["Urgent"] })]);
        // Nothing new, or a field that was not a choice before: no choices.
        assert!(added_choices(&facts(&["low", "high"]), &facts(&["low", "high"]), &labels).is_empty());
        let mut plain = facts(&[]);
        plain.choices.clear();
        assert!(added_choices(&plain, &facts(&["low"]), &labels).is_empty());
    }

    #[test]
    #[allow(clippy::unwrap_used)]
    fn a_revision_that_does_not_request_its_slot_permission_is_reviewed_as_unreachable() {
        let contract: Value = serde_json::from_str(include_str!(
            "../../../../protocol/fixtures/valid/contract-bundle/reference-field-service.json"
        ))
        .unwrap();
        let contents = |permissions: &[&str]| RevisionContents {
            manifest: serde_json::from_value(json!({
                "protocol": 1, "id": "notes", "version": "1.0.0",
                "requires": { "slots": { "job.details.sidebar": "^1.0.0" }, "resources": {}, "actions": {},
                    "hooks": {}, "components": {} },
                "permissions": permissions,
                "ui": { "job.details.sidebar": { "path": "ui/panel.json",
                    "digest": "sha256:0000000000000000000000000000000000000000000000000000000000000000" } },
                "logic": {}
            }))
            .unwrap(),
            pages: Vec::new(),
            panels: Vec::new(),
            storage: None,
            storage_document: None,
        };
        let operations = CollectionOperations::default();
        let review = review(&contents(&[]), &operations, Some(&contract));
        assert_eq!(review.unreachable.len(), 1);
        assert_eq!(review.unreachable[0].id, "job.details.sidebar");
        assert_eq!(
            review.unreachable[0].remedy,
            "Request jobs.read in the feature, then grant it."
        );
        // A publication grants what the revision requests, so requesting it is enough.
        let requested = super::review(&contents(&["jobs.read"]), &operations, Some(&contract));
        assert!(requested.unreachable.is_empty());
        // Without an active contract there is nothing to check against.
        assert!(super::review(&contents(&[]), &operations, None).unreachable.is_empty());
    }

    #[test]
    fn a_board_shows_its_column_card_and_link_labels() {
        let root = json!({
            "type": "board",
            "id": "issues",
            "source": "issues",
            "field": "status",
            "columns": [{ "value": "open", "label": "Open" }, { "value": "resolved", "label": "Resolved" }],
            "title": { "bind": "item.body.summary" },
            "fields": [{ "label": "Severity", "value": { "bind": "item.body.severity" } }],
            "links": [{ "label": "Open issue", "page": "issue" }],
            "moves": [{ "from": ["open"], "to": "resolved" }]
        });
        let mut labels = Vec::new();
        collect_labels(&root, &mut labels);
        assert_eq!(labels, ["Open", "Resolved", "Severity", "Open issue"]);
    }

    #[test]
    fn a_summary_shows_its_tile_link_and_breakdown_labels() {
        let root = json!({
            "type": "stack",
            "children": [
                { "type": "text", "value": "Open work" },
                {
                    "type": "summary",
                    "source": "glance",
                    "tiles": [
                        { "measure": "open", "label": "Open quotes", "link": { "label": "View them", "page": "quotes" } },
                        { "measure": "quoted", "label": "Total quoted", "format": "money", "currency": "USD" }
                    ],
                    "groups": [{ "measure": "bystatus", "label": "Quotes by status" }]
                }
            ]
        });
        let mut labels = Vec::new();
        collect_labels(&root, &mut labels);
        assert_eq!(
            labels,
            [
                "Open work",
                "Open quotes",
                "View them",
                "Total quoted",
                "Quotes by status"
            ]
        );
    }

    /// ADR-0037: a field shown only under a condition and a computed row are named by their
    /// labels like any other, so adding one reads as a page-content change.
    #[test]
    fn conditional_fields_and_computed_rows_show_their_labels() {
        let root = json!({
            "type": "form",
            "id": "visit",
            "submitLabel": "Save",
            "submit": { "saveRecord": { "collection": "visits", "id": { "bind": "slot.recordId" } } },
            "children": [
                { "type": "checkbox", "name": "followUp", "label": "Follow-up needed" },
                {
                    "type": "when",
                    "test": { "eq": [{ "bind": "form.followUp" }, true] },
                    "then": {
                        "type": "dateInput", "name": "followUpOn", "label": "Follow up on",
                        "requiredWhen": { "eq": [{ "bind": "form.followUp" }, true] }
                    },
                    "else": { "type": "text", "value": "No follow-up" }
                },
                {
                    "type": "keyValue",
                    "items": [{
                        "label": "Days until follow-up",
                        "value": { "days": [{ "bind": "now.today" }, { "bind": "form.followUpOn" }] },
                        "when": { "eq": [{ "bind": "form.followUp" }, true] }
                    }]
                }
            ]
        });
        let mut labels = Vec::new();
        collect_labels(&root, &mut labels);
        assert_eq!(
            labels,
            [
                "Follow-up needed",
                "Follow up on",
                "No follow-up",
                "Days until follow-up"
            ]
        );
    }
}
