//! What a revision proposes, and what it changes against the tenant's active revision, as
//! structured facts for Studio to phrase in product language (ADR-0020). Derived only from the
//! built artifact, the environment's active contract and the proposed grants; effective access is
//! still decided by the host on every request, which the review says (`hostDecides`).

use std::collections::{BTreeMap, BTreeSet};

use serde::Serialize;
use serde_json::{Value, json};

use crate::actions::revision_contents::{RevisionContents, RevisionPage};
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
            }
        })
        .collect()
}

/// Labels a page shows: key-value labels, texts, field labels, link labels and a summary's tile,
/// tile-link and breakdown labels (ADR-0036), deduplicated.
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
        Some("input" | "select" | "checkbox" | "link") => push(node["label"].as_str()),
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
                    out.push(change(
                        "collection_fields",
                        &collection.name,
                        json!({ "version": old.version, "removed": removed }),
                        json!({ "version": collection.version, "added": added }),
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
    use serde_json::json;

    use super::collect_labels;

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
}
