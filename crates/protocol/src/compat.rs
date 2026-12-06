//! Checks between two documents, which no single document's validation can express. Mirrored in
//! `packages/protocol/src/compat.ts`; both assert `protocol/fixtures/compatibility/*.json`.
//!
//! Every check returns all issues it finds, in a fixed order, so both languages report the same
//! list for the same input. An empty list means compatible. Run them only on documents that
//! passed validation.

use std::collections::{BTreeMap, BTreeSet};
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
    /// A collection's page `access` (class or anchor) changed between versions.
    AccessChanged,
    /// A query filters on a field that is not one of the collection's indexes.
    NotIndexed,
    /// A query or `createRecord` names a collection without a page access class.
    AccessRequired,
    /// A form field edits the collection's anchor.
    AnchorField,
    /// A `createRecord` does not set the collection's anchor.
    AnchorMissing,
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
            Self::AccessChanged => "access_changed",
            Self::NotIndexed => "not_indexed",
            Self::AccessRequired => "access_required",
            Self::AnchorField => "anchor_field",
            Self::AnchorMissing => "anchor_missing",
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
    pub(crate) fn new(code: IssueCode, at: impl Into<String>) -> Self {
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
///   identical schema (or a string `enum` that only gains values, ADR-0035), `required` is unchanged, every previous index is kept, a new index names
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
            Some(next_schema)
                if !same(schema, next_schema)
                    && crate::field_kinds::added_choices(schema, next_schema).is_none() =>
            {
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
    if previous.access != next.access {
        issues.push(Issue::new(IssueCode::AccessChanged, name));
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

/// One aggregate measure against its collection (ADR-0036): `where` and `groupBy` on indexes
/// (`not_indexed`), a summed `field` declared (`unknown_field`) and numeric
/// (`field_type_mismatch`).
fn check_measure(
    collection: &CollectionDefinition,
    at: &str,
    measure: &crate::types::Measure,
    issues: &mut Vec<Issue>,
) {
    let filtered = measure.filter.iter().flat_map(BTreeMap::keys);
    for field in filtered.chain(measure.group_by.as_ref()) {
        if !collection.indexes.contains(field) {
            issues.push(Issue::new(IssueCode::NotIndexed, format!("{at}.{field}")));
        }
    }
    if let Some(field) = &measure.field {
        match collection.record.properties.get(field) {
            None => issues.push(Issue::new(IssueCode::UnknownField, format!("{at}.{field}"))),
            Some(FieldSchema::Integer { .. } | FieldSchema::Number { .. }) => {}
            Some(_) => issues.push(Issue::new(
                IssueCode::FieldTypeMismatch,
                format!("{at}.{field}"),
            )),
        }
    }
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
            | UiNode::Select { name, .. }
            | UiNode::DateInput { name, .. }
            | UiNode::DateTimeInput { name, .. }
            | UiNode::MoneyInput { name, .. }
            | UiNode::TextArea { name, .. }
            | UiNode::ReferenceSelect { name, .. } => out.push(FormField { name, node }),
            UiNode::Stack { children, .. }
            | UiNode::Columns { children }
            | UiNode::Form { children, .. } => {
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
            | UiNode::Button { .. }
            | UiNode::Link { .. }
            | UiNode::Summary { .. }
            | UiNode::Board { .. }
            | UiNode::HostBlock { .. }
            | UiNode::Menu { .. } => {}
        }
    }
}

/// The forms in a tree, in document order.
fn collect_forms<'a>(node: &'a UiNode, out: &mut Vec<&'a UiNode>) {
    match node {
        UiNode::Form { .. } => out.push(node),
        UiNode::Stack { children, .. } | UiNode::Columns { children } => {
            children.iter().for_each(|c| collect_forms(c, out));
        }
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
    if let Some(fits) = crate::field_kinds::kind_field_fits(field, property) {
        return fits;
    }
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
///   key order); every query names a declared collection (`unknown_collection`) with an `access`
///   class (`access_required`), and each `where` field, in name order, is one of its indexes
///   (`not_indexed` at `data.<key>.<field>`); each aggregate measure, in name order, filters and
///   groups on indexes (`not_indexed`) and sums a declared (`unknown_field`) `integer` or
///   `number` property (`field_type_mismatch`), at `data.<key>.aggregate.<measure>.<field>`;
/// - for every form with `saveRecord` or `createRecord`, in document order: the collection is
///   declared (`unknown_collection` at `form.<id>`), and for `createRecord` it has an `access`
///   class (`access_required`); each field, in document order, names a property
///   (`unknown_field`) whose type it can hold (`field_type_mismatch`): a checkbox a `boolean`, a
///   text input a `string`, a number input a `number` or `integer`, a select a `string` whose
///   `enum`/`const` allow every option (`option_not_allowed`), and is not the collection's
///   anchor (`anchor_field`); a `createRecord` `set` field, in name order, names a property
///   (`unknown_field`), and the anchor is one of them (`anchor_missing` at `form.<id>`); then
///   every required property, in name order, has a field or (create) a `set` value
///   (`required_field_missing`). A `saveRecord` on a collection with `access` updates an existing
///   record (its other properties are kept), so it need not cover the required ones. Fields are
///   at `form.<id>.<field>`.
///
/// Then every board's field (`compat_board.rs`, ADR-0038).
///
/// Forms without `saveRecord` or `createRecord` are not compared: their values only feed
/// `thenAction` or action steps. A form's transition steps are checked first
/// ([`crate::sequence::check_transitions`]).
#[must_use]
pub fn check_tree_storage(tree: &UiTree, storage: &FeatureStorage) -> Vec<Issue> {
    let mut issues = Vec::new();
    // Record sources and queries in one key order, as on the wire.
    let mut keys: Vec<&String> = tree.records.keys().chain(tree.queries.keys()).collect();
    keys.sort();
    for key in keys {
        if let Some(locator) = tree.records.get(key) {
            if !storage.collections.contains_key(&locator.collection) {
                issues.push(Issue::new(
                    IssueCode::UnknownCollection,
                    format!("data.{key}"),
                ));
            }
            continue;
        }
        let Some(query) = tree.queries.get(key) else {
            continue;
        };
        let Some(collection) = storage.collections.get(&query.collection) else {
            issues.push(Issue::new(
                IssueCode::UnknownCollection,
                format!("data.{key}"),
            ));
            continue;
        };
        if collection.access.is_none() {
            issues.push(Issue::new(IssueCode::AccessRequired, format!("data.{key}")));
        }
        for field in query.filter.iter().flat_map(BTreeMap::keys) {
            if !collection.indexes.contains(field) {
                issues.push(Issue::new(
                    IssueCode::NotIndexed,
                    format!("data.{key}.{field}"),
                ));
            }
        }
        if let Some(order) = &query.order_by
            && let Err(missing) = crate::field_kinds::check_order(collection, order)
        {
            let code = if missing {
                IssueCode::UnknownField
            } else {
                IssueCode::FieldTypeMismatch
            };
            issues.push(Issue::new(code, format!("data.{key}.orderBy")));
        }
        for (name, measure) in query.aggregate.iter().flatten() {
            check_measure(
                collection,
                &format!("data.{key}.aggregate.{name}"),
                measure,
                &mut issues,
            );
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
        crate::sequence::check_transitions(tree, storage, id, submit, &mut issues);
        let target = submit
            .save_record
            .as_ref()
            .map(|locator| &locator.collection)
            .or_else(|| {
                submit
                    .create_record
                    .as_ref()
                    .map(|create| &create.collection)
            });
        let Some(target) = target else {
            continue;
        };
        let Some(collection) = storage.collections.get(target) else {
            issues.push(Issue::new(
                IssueCode::UnknownCollection,
                format!("form.{id}"),
            ));
            continue;
        };
        let anchor = collection
            .access
            .as_ref()
            .map(|access| access.anchor.as_str());
        if submit.create_record.is_some() && anchor.is_none() {
            issues.push(Issue::new(IssueCode::AccessRequired, format!("form.{id}")));
        }
        let mut fields = Vec::new();
        collect_fields(children, &mut fields);
        for field in &fields {
            let at = format!("form.{id}.{}", field.name);
            match collection.record.properties.get(field.name) {
                None => issues.push(Issue::new(IssueCode::UnknownField, at)),
                Some(property) => {
                    if !field_fits(field.node, property, &at, &mut issues) {
                        issues.push(Issue::new(IssueCode::FieldTypeMismatch, at));
                    } else if Some(field.name) == anchor {
                        issues.push(Issue::new(IssueCode::AnchorField, at));
                    }
                }
            }
        }
        let mut names: BTreeSet<&str> = fields.iter().map(|field| field.name).collect();
        if let Some(create) = &submit.create_record {
            let set: Vec<&String> = create.set.iter().flat_map(BTreeMap::keys).collect();
            for field in &set {
                if !collection.record.properties.contains_key(*field) {
                    issues.push(Issue::new(
                        IssueCode::UnknownField,
                        format!("form.{id}.{field}"),
                    ));
                }
                names.insert(field.as_str());
            }
            if let Some(anchor) = anchor
                && !set.iter().any(|field| field.as_str() == anchor)
            {
                issues.push(Issue::new(IssueCode::AnchorMissing, format!("form.{id}")));
            }
        } else if anchor.is_some() {
            continue;
        }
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
    crate::compat_board::check_boards(tree, storage, &mut issues);
    issues
}
