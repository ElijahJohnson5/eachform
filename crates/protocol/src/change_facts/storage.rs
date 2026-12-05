//! Storage facts: new collections, schema changes storage accepts or refuses (the protocol's
//! collection compatibility check, which storage enforces), and the record operations the pages
//! use per collection.

use std::collections::{BTreeMap, BTreeSet};

use super::{AddedChoices, Fact, SchemaIssue, Side};
use crate::compat::{IssueCode, check_collection_compatibility};
use crate::types::{CollectionDefinition, RecordOperation};

/// Fields a change adds to or removes from collection schemas, per collection.
#[derive(Debug, Default)]
pub(super) struct SchemaChanges {
    /// New optional fields of collections whose change storage accepts.
    pub added: BTreeMap<String, BTreeSet<String>>,
    /// Fields records may have that the candidate's schema lacks.
    pub removed: BTreeMap<String, BTreeSet<String>>,
}

impl SchemaChanges {
    /// Whether `field` of `collection` is added or removed by the change.
    pub(super) fn touches(&self, collection: &str, field: &str) -> bool {
        [&self.added, &self.removed].iter().any(|map| {
            map.get(collection)
                .is_some_and(|fields| fields.contains(field))
        })
    }
}

fn sorted(fields: impl IntoIterator<Item = String>) -> Vec<String> {
    let set: BTreeSet<String> = fields.into_iter().collect();
    set.into_iter().collect()
}

/// Pages of `side` that show or edit one of `fields` of `collection`.
fn pages_showing(side: &Side, collection: &str, fields: &BTreeSet<String>) -> Vec<String> {
    side.pages
        .iter()
        .filter(|(_, page)| {
            page.signature
                .fields
                .iter()
                .any(|(c, f)| c == collection && fields.contains(f))
        })
        .map(|(id, _)| id.clone())
        .collect()
}

/// Collection facts of `candidate` against `installed`.
pub(super) fn facts(installed: &Side, candidate: &Side, out: &mut Vec<Fact>) -> SchemaChanges {
    let mut changes = SchemaChanges::default();
    let before = &installed.storage.collections;
    let after = &candidate.storage.collections;
    for (name, next) in after {
        match before.get(name) {
            None => out.push(added(name, next)),
            Some(previous) => {
                if let Some(fact) =
                    changed(name, previous, next, installed, candidate, &mut changes)
                {
                    out.push(fact);
                }
            }
        }
    }
    for (name, previous) in before {
        if after.contains_key(name) {
            continue;
        }
        let fields: BTreeSet<String> = previous.record.properties.keys().cloned().collect();
        let pages = pages_showing(installed, name, &fields);
        changes.removed.insert(name.clone(), fields.clone());
        out.push(Fact::SchemaBreaking {
            collection: name.clone(),
            issues: vec![SchemaIssue {
                code: IssueCode::CollectionRemoved.as_str().to_owned(),
                at: name.clone(),
            }],
            fields: sorted(fields),
            pages,
        });
    }
    changes
}

fn added(name: &str, collection: &CollectionDefinition) -> Fact {
    Fact::CollectionAdded {
        collection: name.to_owned(),
        description: collection.description.clone(),
        version: collection.version,
        access: collection.access.clone(),
        fields: sorted(collection.record.properties.keys().cloned()),
        required: sorted(collection.record.required_fields().iter().cloned()),
    }
}

fn changed(
    name: &str,
    previous: &CollectionDefinition,
    next: &CollectionDefinition,
    installed: &Side,
    candidate: &Side,
    changes: &mut SchemaChanges,
) -> Option<Fact> {
    let issues = check_collection_compatibility(name, previous, next);
    let old: BTreeSet<String> = previous.record.properties.keys().cloned().collect();
    let new: BTreeSet<String> = next.record.properties.keys().cloned().collect();
    if !issues.is_empty() {
        let removed: BTreeSet<String> = old.difference(&new).cloned().collect();
        let pages = pages_showing(installed, name, &removed);
        changes.removed.insert(name.to_owned(), removed.clone());
        return Some(Fact::SchemaBreaking {
            collection: name.to_owned(),
            issues: issues
                .into_iter()
                .map(|issue| SchemaIssue {
                    code: issue.code.as_str().to_owned(),
                    at: issue.at,
                })
                .collect(),
            fields: sorted(removed),
            pages,
        });
    }
    if next.version == previous.version {
        return None;
    }
    let fields: BTreeSet<String> = new.difference(&old).cloned().collect();
    let old_indexes: BTreeSet<&String> = previous.indexes.iter().collect();
    let indexes = sorted(
        next.indexes
            .iter()
            .filter(|index| !old_indexes.contains(index))
            .cloned(),
    );
    let mut other = Vec::new();
    if previous.description != next.description {
        other.push("description".to_owned());
    }
    if previous.max_record_bytes != next.max_record_bytes {
        other.push("maxRecordBytes".to_owned());
    }
    if previous.max_records_per_tenant != next.max_records_per_tenant {
        other.push("maxRecordsPerTenant".to_owned());
    }
    let choices: Vec<AddedChoices> = previous
        .record
        .properties
        .iter()
        .filter_map(|(field, schema)| {
            let values =
                crate::field_kinds::added_choices(schema, next.record.properties.get(field)?)?;
            (!values.is_empty()).then(|| AddedChoices {
                field: field.clone(),
                values,
            })
        })
        .collect();
    let mut shown = fields.clone();
    shown.extend(choices.iter().map(|choice| choice.field.clone()));
    let pages = pages_showing(candidate, name, &shown);
    changes.added.insert(name.to_owned(), fields.clone());
    Some(Fact::SchemaAdditive {
        collection: name.to_owned(),
        from_version: previous.version,
        to_version: next.version,
        fields: sorted(fields),
        indexes,
        changes: other,
        choices,
        pages,
    })
}

/// The record operations a side's pages use, per collection with a page access class (the
/// runtime ignores operations on others, and installations grant only these).
pub(super) fn operations(side: &Side) -> BTreeMap<String, BTreeSet<RecordOperation>> {
    let mut out: BTreeMap<String, BTreeSet<RecordOperation>> = BTreeMap::new();
    for page in side.pages.values() {
        for (collection, operations) in &page.signature.operations {
            let with_access = side
                .storage
                .collections
                .get(collection)
                .is_some_and(|definition| definition.access.is_some());
            if with_access {
                out.entry(collection.clone())
                    .or_default()
                    .extend(operations.iter().copied());
            }
        }
    }
    out
}

fn by_name(operations: Option<&BTreeSet<RecordOperation>>) -> Vec<RecordOperation> {
    let mut list: Vec<RecordOperation> = operations.into_iter().flatten().copied().collect();
    list.sort_by_key(|operation| operation.name());
    list
}

/// `records.operations` facts for the candidate's collections whose operations changed; returns
/// those collections.
pub(super) fn operation_facts(
    installed: &Side,
    candidate: &Side,
    out: &mut Vec<Fact>,
) -> BTreeSet<String> {
    let before = operations(installed);
    let after = operations(candidate);
    let mut changed = BTreeSet::new();
    for name in candidate.storage.collections.keys() {
        if before.get(name) != after.get(name) {
            changed.insert(name.clone());
            out.push(Fact::RecordsOperations {
                collection: name.clone(),
                before: by_name(before.get(name)),
                after: by_name(after.get(name)),
            });
        }
    }
    changed
}
