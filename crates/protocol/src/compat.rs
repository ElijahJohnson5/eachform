//! Checks between two documents, which no single document's validation can express. Mirrored in
//! `packages/protocol/src/compat.ts`; both assert `protocol/fixtures/compatibility/*.json`.
//!
//! Every check returns all issues it finds, in a fixed order, so both languages report the same
//! list for the same input. An empty list means compatible. Run them only on documents that
//! passed validation.

use std::collections::BTreeSet;
use std::fmt;

use serde::Serialize;

use crate::canonical::canonical_json;
use crate::types::{CollectionDefinition, FeatureStorage};

/// Why two documents are not compatible.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, PartialOrd, Ord)]
pub enum IssueCode {
    /// A collection of the previous storage is missing from the next one.
    CollectionRemoved,
    /// The next collection version is lower than the previous one.
    VersionDecreased,
    /// Same collection version, different definition.
    SameVersionChanged,
    /// A previous property is missing from the next record schema.
    PropertyRemoved,
    /// A previous property's schema changed.
    PropertyChanged,
    /// A property became required.
    RequiredAdded,
    /// A property is no longer required.
    RequiredRemoved,
    /// A previous index is missing from the next collection.
    IndexRemoved,
    /// A new index names a property that existing records may already hold.
    IndexOnExistingField,
    /// `maxRecordBytes` decreased, so existing records may no longer fit.
    MaxRecordBytesDecreased,
}

impl IssueCode {
    /// Stable snake-case name, identical to the TypeScript codes.
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::CollectionRemoved => "collection_removed",
            Self::VersionDecreased => "version_decreased",
            Self::SameVersionChanged => "same_version_changed",
            Self::PropertyRemoved => "property_removed",
            Self::PropertyChanged => "property_changed",
            Self::RequiredAdded => "required_added",
            Self::RequiredRemoved => "required_removed",
            Self::IndexRemoved => "index_removed",
            Self::IndexOnExistingField => "index_on_existing_field",
            Self::MaxRecordBytesDecreased => "max_record_bytes_decreased",
        }
    }
}

impl fmt::Display for IssueCode {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.as_str())
    }
}

/// One incompatibility and where it is.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Issue {
    /// What is wrong.
    pub code: IssueCode,
    /// Where: `<collection>` or `<collection>.<field>`.
    pub at: String,
}

impl Issue {
    fn new(code: IssueCode, at: impl Into<String>) -> Self {
        Self {
            code,
            at: at.into(),
        }
    }
}

impl fmt::Display for Issue {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "{} at {}", self.code, self.at)
    }
}

/// Whether two values have the same RFC 8785 canonical form.
fn same<T: Serialize>(a: &T, b: &T) -> bool {
    matches!((canonical_json(a), canonical_json(b)), (Ok(a), Ok(b)) if a == b)
}

/// Checks that `next` may replace `previous` for the collection `name` while records written
/// under `previous` stay valid and indexed.
///
/// - A lower version is `version_decreased` (nothing else is compared).
/// - The same version must be the same definition (canonical JSON), else `same_version_changed`.
/// - A higher version must be additive: every previous property is kept with a canonically
///   identical schema, `required` is unchanged, every previous index is kept, a new index names
///   a new property, and `maxRecordBytes` does not decrease. New optional properties, new
///   indexes on them, descriptions and `maxRecordsPerTenant` may change freely.
#[must_use]
pub fn check_collection_compatibility(
    name: &str,
    previous: &CollectionDefinition,
    next: &CollectionDefinition,
) -> Vec<Issue> {
    if next.version < previous.version {
        return vec![Issue::new(IssueCode::VersionDecreased, name)];
    }
    if next.version == previous.version {
        return if same(previous, next) {
            Vec::new()
        } else {
            vec![Issue::new(IssueCode::SameVersionChanged, name)]
        };
    }
    let mut issues = Vec::new();
    let at = |field: &str| format!("{name}.{field}");
    for (field, schema) in &previous.record.properties {
        match next.record.properties.get(field) {
            None => issues.push(Issue::new(IssueCode::PropertyRemoved, at(field))),
            Some(next_schema) if !same(schema, next_schema) => {
                issues.push(Issue::new(IssueCode::PropertyChanged, at(field)));
            }
            Some(_) => {}
        }
    }
    let previous_required: BTreeSet<&String> = previous.record.required_fields().iter().collect();
    let next_required: BTreeSet<&String> = next.record.required_fields().iter().collect();
    for field in next_required.difference(&previous_required) {
        issues.push(Issue::new(IssueCode::RequiredAdded, at(field)));
    }
    for field in previous_required.difference(&next_required) {
        issues.push(Issue::new(IssueCode::RequiredRemoved, at(field)));
    }
    let previous_indexes: BTreeSet<&String> = previous.indexes.iter().collect();
    let next_indexes: BTreeSet<&String> = next.indexes.iter().collect();
    for field in previous_indexes.difference(&next_indexes) {
        issues.push(Issue::new(IssueCode::IndexRemoved, at(field)));
    }
    for field in next_indexes.difference(&previous_indexes) {
        if previous.record.properties.contains_key(*field) {
            issues.push(Issue::new(IssueCode::IndexOnExistingField, at(field)));
        }
    }
    if next.max_record_bytes < previous.max_record_bytes {
        issues.push(Issue::new(IssueCode::MaxRecordBytesDecreased, name));
    }
    issues
}

/// Checks a feature's next storage against its previous one: no collection is removed and every
/// kept collection passes [`check_collection_compatibility`]. New collections are allowed.
/// Collections are compared in name order.
#[must_use]
pub fn check_storage_compatibility(previous: &FeatureStorage, next: &FeatureStorage) -> Vec<Issue> {
    let mut issues = Vec::new();
    for (name, collection) in &previous.collections {
        match next.collections.get(name) {
            None => issues.push(Issue::new(IssueCode::CollectionRemoved, name.as_str())),
            Some(next_collection) => issues.extend(check_collection_compatibility(
                name,
                collection,
                next_collection,
            )),
        }
    }
    issues
}
