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
use crate::types::{
    CollectionDefinition, FeatureStorage, FieldSchema, InputType, SelectOption, UiNode, UiTree,
};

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
    /// A record source or `saveRecord` names a collection the storage does not declare.
    UnknownCollection,
    /// A form field has no property of that name in the saved collection's record schema.
    UnknownField,
    /// A form field cannot hold the property's type.
    FieldTypeMismatch,
    /// A select option is not one of the property's `enum` (or `const`) values.
    OptionNotAllowed,
    /// A required property of the saved collection has no form field.
    RequiredFieldMissing,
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
            Self::UnknownCollection => "unknown_collection",
            Self::UnknownField => "unknown_field",
            Self::FieldTypeMismatch => "field_type_mismatch",
            Self::OptionNotAllowed => "option_not_allowed",
            Self::RequiredFieldMissing => "required_field_missing",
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
    /// Where. Storage checks: `<collection>` or `<collection>.<field>`. Tree checks:
    /// `data.<key>`, `form.<id>` or `form.<id>.<field>`.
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

/// A form field found in a tree: its name and node.
struct FormField<'a> {
    name: &'a str,
    node: &'a UiNode,
}

/// The fields among `nodes` and their descendants, in document order.
fn collect_fields<'a>(nodes: impl IntoIterator<Item = &'a UiNode>, out: &mut Vec<FormField<'a>>) {
    for node in nodes {
        match node {
            UiNode::Checkbox { name, .. }
            | UiNode::Input { name, .. }
            | UiNode::Select { name, .. } => out.push(FormField { name, node }),
            UiNode::Stack { children, .. } | UiNode::Form { children, .. } => {
                collect_fields(children, out);
            }
            UiNode::When {
                then, otherwise, ..
            } => {
                collect_fields(std::iter::once(&**then), out);
                collect_fields(otherwise.as_deref(), out);
            }
            UiNode::List { item, .. } => collect_fields(std::iter::once(&**item), out),
            UiNode::Text { .. }
            | UiNode::Badge { .. }
            | UiNode::Alert { .. }
            | UiNode::KeyValue { .. }
            | UiNode::Button { .. } => {}
        }
    }
}

/// The forms in a tree, in document order.
fn collect_forms<'a>(node: &'a UiNode, out: &mut Vec<&'a UiNode>) {
    match node {
        UiNode::Form { .. } => out.push(node),
        UiNode::Stack { children, .. } => children.iter().for_each(|c| collect_forms(c, out)),
        UiNode::When {
            then, otherwise, ..
        } => {
            collect_forms(then, out);
            if let Some(otherwise) = otherwise {
                collect_forms(otherwise, out);
            }
        }
        UiNode::List { item, .. } => collect_forms(item, out),
        _ => {}
    }
}

/// Whether every option is allowed by the property's `enum` and `const`.
fn options_allowed(
    options: &[SelectOption],
    allowed: Option<&Vec<String>>,
    constant: Option<&String>,
) -> bool {
    options.iter().all(|option| {
        allowed.is_none_or(|values| values.contains(&option.value))
            && constant.is_none_or(|value| *value == option.value)
    })
}

/// Whether `field` can hold values of `property`; records `option_not_allowed` for a select.
fn field_fits(field: &UiNode, property: &FieldSchema, at: &str, issues: &mut Vec<Issue>) -> bool {
    match (field, property) {
        (UiNode::Checkbox { .. }, FieldSchema::Boolean { .. })
        | (
            UiNode::Input {
                input_type: InputType::Text,
                ..
            },
            FieldSchema::String { .. },
        )
        | (
            UiNode::Input {
                input_type: InputType::Number,
                ..
            },
            FieldSchema::Number { .. } | FieldSchema::Integer { .. },
        ) => true,
        (
            UiNode::Select { options, .. },
            FieldSchema::String {
                allowed, constant, ..
            },
        ) => {
            if !options_allowed(options, allowed.as_ref(), constant.as_ref()) {
                issues.push(Issue::new(IssueCode::OptionNotAllowed, at));
            }
            true
        }
        _ => false,
    }
}

/// Checks a UI tree against the storage of its feature (both documents valid):
///
/// - every record source names a declared collection (`unknown_collection` at `data.<key>`, in
///   key order);
/// - for every form with `saveRecord`, in document order: the collection is declared
///   (`unknown_collection` at `form.<id>`); each field, in document order, names a property
///   (`unknown_field`) whose type it can hold (`field_type_mismatch`): a checkbox a `boolean`, a
///   text input a `string`, a number input a `number` or `integer`, a select a `string` whose
///   `enum`/`const` allow every option (`option_not_allowed`); then every required property, in
///   name order, has a field (`required_field_missing`). Fields are at `form.<id>.<field>`.
///
/// Forms without `saveRecord` are not compared: their values only feed `thenAction`.
#[must_use]
pub fn check_tree_storage(tree: &UiTree, storage: &FeatureStorage) -> Vec<Issue> {
    let mut issues = Vec::new();
    for (key, locator) in &tree.records {
        if !storage.collections.contains_key(&locator.collection) {
            issues.push(Issue::new(
                IssueCode::UnknownCollection,
                format!("data.{key}"),
            ));
        }
    }
    let mut forms = Vec::new();
    collect_forms(&tree.root, &mut forms);
    for form in forms {
        let UiNode::Form {
            id,
            submit,
            children,
            ..
        } = form
        else {
            continue;
        };
        let Some(target) = &submit.save_record else {
            continue;
        };
        let Some(collection) = storage.collections.get(&target.collection) else {
            issues.push(Issue::new(
                IssueCode::UnknownCollection,
                format!("form.{id}"),
            ));
            continue;
        };
        let mut fields = Vec::new();
        collect_fields(children, &mut fields);
        for field in &fields {
            let at = format!("form.{id}.{}", field.name);
            match collection.record.properties.get(field.name) {
                None => issues.push(Issue::new(IssueCode::UnknownField, at)),
                Some(property) => {
                    if !field_fits(field.node, property, &at, &mut issues) {
                        issues.push(Issue::new(IssueCode::FieldTypeMismatch, at));
                    }
                }
            }
        }
        let names: BTreeSet<&str> = fields.iter().map(|field| field.name).collect();
        let required: BTreeSet<&String> = collection.record.required_fields().iter().collect();
        for property in required {
            if !names.contains(property.as_str()) {
                issues.push(Issue::new(
                    IssueCode::RequiredFieldMissing,
                    format!("form.{id}.{property}"),
                ));
            }
        }
    }
    issues
}
