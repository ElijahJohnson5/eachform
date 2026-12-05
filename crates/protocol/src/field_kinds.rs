//! Field kinds (ADR-0035): which form fields hold which kinded record fields, which choice
//! changes saved records survive, and which fields a query may order by. Mirrored in
//! `packages/protocol/src/field-kinds.ts`; both assert `protocol/fixtures/compatibility/*.json`.

use std::collections::BTreeSet;

use crate::canonical::canonical_json;
use crate::types::{
    CollectionDefinition, FieldSchema, IntegerKind, QueryOrder, StringKind, UiNode,
};

/// The values `next` adds to the string `enum` of `previous` when the change only widens the
/// choice (every previous value kept, nothing else different, order free): records saved under
/// `previous` hold one of its values, so they stay valid. `None` for any other change.
#[must_use]
pub fn added_choices(previous: &FieldSchema, next: &FieldSchema) -> Option<Vec<String>> {
    let (
        FieldSchema::String {
            allowed: Some(before),
            ..
        },
        FieldSchema::String {
            allowed: Some(after),
            ..
        },
    ) = (previous, next)
    else {
        return None;
    };
    if !before.iter().all(|value| after.contains(value)) {
        return None;
    }
    let without = |schema: &FieldSchema| {
        let mut copy = schema.clone();
        if let FieldSchema::String { allowed, .. } = &mut copy {
            *allowed = None;
        }
        canonical_json(&copy).ok()
    };
    let (a, b) = (without(previous)?, without(next)?);
    if a != b {
        return None;
    }
    let kept: BTreeSet<&String> = before.iter().collect();
    Some(
        after
            .iter()
            .filter(|value| !kept.contains(value))
            .cloned()
            .collect(),
    )
}

/// Whether a kinded form field can hold `property`: `Some(fits)` for the ADR-0035 field nodes,
/// `None` for the others (checked by the caller).
#[must_use]
pub fn kind_field_fits(field: &UiNode, property: &FieldSchema) -> Option<bool> {
    let string_kind = match property {
        FieldSchema::String { kind, .. } => Some(*kind),
        _ => None,
    };
    Some(match field {
        UiNode::DateInput { .. } => string_kind == Some(Some(StringKind::Date)),
        UiNode::DateTimeInput { .. } => string_kind == Some(Some(StringKind::DateTime)),
        UiNode::TextArea { .. } => matches!(
            property,
            FieldSchema::String {
                kind: None | Some(StringKind::LongText),
                allowed: None,
                constant: None,
                ..
            }
        ),
        UiNode::ReferenceSelect { entity, .. } => matches!(
            property,
            FieldSchema::String {
                kind: Some(StringKind::Reference),
                entity: Some(named),
                ..
            } if named == entity
        ),
        UiNode::MoneyInput { currency, .. } => matches!(
            property,
            FieldSchema::Integer {
                kind: Some(IntegerKind::Money),
                currency: Some(code),
                ..
            } if code == currency
        ),
        _ => return None,
    })
}

/// Whether a query may order `collection`'s records by `order`: a top-level property of type
/// string, integer, number or boolean. `Err(true)` when the property does not exist,
/// `Err(false)` when it is not a scalar.
///
/// # Errors
///
/// When the field cannot order the records (see above).
pub fn check_order(collection: &CollectionDefinition, order: &QueryOrder) -> Result<(), bool> {
    match collection.record.properties.get(&order.field) {
        None => Err(true),
        Some(
            FieldSchema::String { .. }
            | FieldSchema::Integer { .. }
            | FieldSchema::Number { .. }
            | FieldSchema::Boolean { .. },
        ) => Ok(()),
        Some(_) => Err(false),
    }
}
