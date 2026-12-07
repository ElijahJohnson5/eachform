//! Feature records a page or panel needs that the installation does not grant. The runtime
//! withholds a slot panel (region layouts and menu arrangements included), and a page with its
//! navigation entry, when its tree touches a collection the installation does not grant
//! ("collection not granted"), or performs an operation on a collection with an access class
//! that the installation's collection operations do not list ("collection operation not
//! granted"): `static_withhold_reason` and `Installation::operation_granted` in
//! `crates/runtime`. A collection without an access class needs no operations, only the grant.
//! The operations a tree performs are [`revision_contents::tree_operations`], the runtime's own
//! derivation.

use std::collections::{BTreeMap, BTreeSet};

use eachform_protocol::{FeatureStorage, RecordOperation};
use serde::Serialize;

use crate::actions::revision_contents::{self, RevisionContents};
use crate::support::names::{CollectionOperations, Names};

/// One collection a contribution cannot use as installed.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MissingRecords {
    pub collection: String,
    /// `false`: the installation does not grant the collection at all.
    pub collection_granted: bool,
    /// The operations the contribution needs that are not granted (all it performs when the
    /// collection is not granted, in the protocol's order).
    pub operations: Vec<String>,
    /// The operations the installation grants on it now.
    pub granted: Vec<String>,
}

/// What an installation grants of a feature's records.
#[derive(Debug, Clone, Copy)]
pub struct RecordGrants<'a> {
    pub collections: &'a Names,
    pub operations: &'a CollectionOperations,
}

/// The records each slot panel and page of a revision cannot use as installed, by slot name
/// and by page id. Empty for what is fine.
#[derive(Debug, Clone, Default)]
pub struct RecordNeeds {
    pub slots: BTreeMap<String, Vec<MissingRecords>>,
    pub pages: BTreeMap<String, Vec<MissingRecords>>,
}

impl RecordNeeds {
    /// Every slot panel and page of `contents` against `grants`.
    pub fn of(contents: &RevisionContents, grants: RecordGrants<'_>) -> laravel::Result<Self> {
        let storage = contents.storage.as_ref();
        let mut needs = Self::default();
        for (slot, tree) in &contents.panels {
            let missing = missing(&revision_contents::tree_operations(tree)?, storage, grants);
            if !missing.is_empty() {
                needs.slots.insert(slot.clone(), missing);
            }
        }
        for page in &contents.pages {
            let missing = missing(&revision_contents::tree_operations(&page.tree)?, storage, grants);
            if !missing.is_empty() {
                needs.pages.insert(page.id.clone(), missing);
            }
        }
        Ok(needs)
    }
}

/// The collections of `performed` that `grants` leave the tree short of. A collection the
/// feature does not declare is left out: the build refuses such a tree already.
pub fn missing(
    performed: &BTreeMap<String, BTreeSet<RecordOperation>>,
    storage: Option<&FeatureStorage>,
    grants: RecordGrants<'_>,
) -> Vec<MissingRecords> {
    let mut out = Vec::new();
    for (collection, operations) in performed {
        let Some(declared) = storage.and_then(|storage| storage.collections.get(collection)) else {
            continue;
        };
        let granted: Vec<String> = grants
            .operations
            .0
            .get(collection)
            .map(|names| names.0.clone())
            .unwrap_or_default();
        let collection_granted = grants.collections.contains(collection);
        // Operations count only under an access class; granted ones only on a granted collection.
        let granted = if collection_granted { granted } else { Vec::new() };
        let lacking: Vec<String> = if declared.access.is_some() {
            operations
                .iter()
                .map(|operation| operation.name())
                .filter(|name| !granted.iter().any(|g| g == name))
                .map(str::to_owned)
                .collect()
        } else {
            Vec::new()
        };
        if collection_granted && lacking.is_empty() {
            continue;
        }
        out.push(MissingRecords {
            collection: collection.clone(),
            collection_granted,
            operations: lacking,
            granted: in_order(&granted),
        });
    }
    out
}

/// Operation names in the protocol's order (read, list, create, update, transition).
fn in_order(names: &[String]) -> Vec<String> {
    let order = |name: &String| {
        [
            RecordOperation::Read,
            RecordOperation::List,
            RecordOperation::Create,
            RecordOperation::Update,
            RecordOperation::Transition,
        ]
        .iter()
        .position(|operation| operation.name() == name)
    };
    let mut names = names.to_vec();
    names.sort_by_key(order);
    names
}

/// Why these records keep the contribution from showing, for the finding's sentence.
pub fn why(missing: &[MissingRecords]) -> String {
    let parts: Vec<String> = missing
        .iter()
        .map(|records| {
            if records.collection_granted {
                format!(
                    "{} on the {} collection",
                    super::list(&strs(&records.operations)),
                    records.collection
                )
            } else {
                format!("the {} collection", records.collection)
            }
        })
        .collect();
    format!(
        "it needs {}, which the installation does not grant",
        super::list(&strs(&parts))
    )
}

/// What to grant: each collection with every operation it should then have.
pub fn remedy(missing: &[MissingRecords]) -> String {
    let parts: Vec<String> = missing
        .iter()
        .map(|records| {
            let all = complete(records);
            match (records.collection_granted, all.is_empty()) {
                (false, true) => format!("the {} collection", records.collection),
                (false, false) => format!(
                    "the {} collection with {}",
                    records.collection,
                    super::list(&strs(&all))
                ),
                (true, _) => format!("{} on the {} collection", super::list(&strs(&all)), records.collection),
            }
        })
        .collect();
    format!("Grant {}.", super::list(&strs(&parts)))
}

/// The operations the collection should be granted: what it has and what it lacks (none for a
/// collection without an access class: its grant is enough).
pub fn complete(records: &MissingRecords) -> Vec<String> {
    let mut all = records.granted.clone();
    all.extend(records.operations.iter().cloned());
    let mut all = in_order(&all);
    all.dedup();
    all
}

fn strs(names: &[String]) -> Vec<&str> {
    names.iter().map(String::as_str).collect()
}

#[cfg(test)]
#[allow(clippy::unwrap_used)]
mod tests {
    use std::collections::{BTreeMap, BTreeSet};

    use eachform_protocol::{FeatureStorage, RecordOperation};
    use serde_json::json;

    use super::{MissingRecords, RecordGrants, complete, missing, remedy, why};
    use crate::actions::revision_contents::tree_operations;
    use crate::support::names::{CollectionOperations, Names};

    /// `notes` under an access class, `drafts` without one.
    fn storage() -> FeatureStorage {
        let collection = |access: bool| {
            let mut collection = json!({
                "version": 1,
                "description": "Notes.",
                "record": {
                    "type": "object",
                    "additionalProperties": false,
                    "properties": { "app": { "type": "string", "minLength": 1, "maxLength": 128 } },
                    "required": ["app"]
                },
                "indexes": ["app"],
                "maxRecordBytes": 1024,
                "maxRecordsPerTenant": 100
            });
            if access {
                collection["access"] = json!({ "class": "app-records", "anchor": "app" });
            }
            collection
        };
        serde_json::from_value(json!({
            "protocol": 1,
            "collections": { "notes": collection(true), "drafts": collection(false) }
        }))
        .unwrap()
    }

    fn performs(collection: &str, operations: &[RecordOperation]) -> BTreeMap<String, BTreeSet<RecordOperation>> {
        BTreeMap::from([(collection.to_owned(), operations.iter().copied().collect())])
    }

    fn operations(pairs: &[(&str, &[&str])]) -> CollectionOperations {
        CollectionOperations(
            pairs
                .iter()
                .map(|(collection, ops)| ((*collection).to_owned(), Names::new(ops.iter().copied())))
                .collect(),
        )
    }

    fn check(
        performed: &BTreeMap<String, BTreeSet<RecordOperation>>,
        collections: &[&str],
        granted: &CollectionOperations,
    ) -> Vec<MissingRecords> {
        let collections = Names::new(collections.iter().copied());
        let grants = RecordGrants {
            collections: &collections,
            operations: granted,
        };
        missing(performed, Some(&storage()), grants)
    }

    #[test]
    fn a_tree_performs_what_the_runtime_derives() {
        let tree = json!({
            "protocol": 1,
            "data": { "notes": { "query": { "collection": "notes", "where": { "app": "x" }, "limit": 20 } } },
            "root": {
                "type": "stack",
                "children": [
                    { "type": "list", "items": { "bind": "data.notes.items" }, "item": { "type": "text", "value": "n" } },
                    {
                        "type": "form",
                        "id": "add",
                        "submitLabel": "Add",
                        "submit": { "createRecord": { "collection": "notes", "set": {} } },
                        "children": [{ "type": "input", "inputType": "text", "name": "text", "label": "Note" }]
                    }
                ]
            }
        });
        let performed = tree_operations(&tree).unwrap();
        assert_eq!(
            performed,
            performs("notes", &[RecordOperation::List, RecordOperation::Create])
        );
    }

    #[test]
    fn operations_the_installation_does_not_list_are_missing_with_what_it_has() {
        let performed = performs(
            "notes",
            &[RecordOperation::Read, RecordOperation::List, RecordOperation::Create],
        );
        let found = check(&performed, &["notes"], &operations(&[("notes", &["read"])]));
        assert_eq!(
            found,
            vec![MissingRecords {
                collection: "notes".to_owned(),
                collection_granted: true,
                operations: vec!["list".to_owned(), "create".to_owned()],
                granted: vec!["read".to_owned()],
            }]
        );
        assert_eq!(
            why(&found),
            "it needs list and create on the notes collection, which the installation does not grant"
        );
        assert_eq!(remedy(&found), "Grant read, list and create on the notes collection.");
        assert_eq!(complete(&found[0]), ["read", "list", "create"]);
    }

    #[test]
    fn a_collection_the_installation_does_not_grant_needs_its_grant_and_operations() {
        let performed = performs("notes", &[RecordOperation::List, RecordOperation::Create]);
        let found = check(&performed, &[], &operations(&[]));
        assert!(!found[0].collection_granted);
        assert_eq!(found[0].operations, ["list", "create"]);
        assert_eq!(
            why(&found),
            "it needs the notes collection, which the installation does not grant"
        );
        assert_eq!(remedy(&found), "Grant the notes collection with list and create.");
    }

    #[test]
    fn without_an_access_class_the_grant_is_enough() {
        let performed = performs("drafts", &[RecordOperation::Read, RecordOperation::Update]);
        assert!(check(&performed, &["drafts"], &operations(&[])).is_empty());
        let found = check(&performed, &[], &operations(&[]));
        assert!(found[0].operations.is_empty());
        assert_eq!(remedy(&found), "Grant the drafts collection.");
    }

    #[test]
    fn granted_operations_and_undeclared_collections_are_not_reported() {
        let performed = performs("notes", &[RecordOperation::List]);
        assert!(check(&performed, &["notes"], &operations(&[("notes", &["list", "read"])])).is_empty());
        assert!(check(&performs("gone", &[RecordOperation::Read]), &[], &operations(&[])).is_empty());
    }
}
