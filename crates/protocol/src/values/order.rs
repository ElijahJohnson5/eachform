//! The order of a record list (`orderBy`, ADR-0035), as `packages/protocol/src/record-order.ts`
//! orders it for the TS host SDK's page queries and Studio's previews. Text orders by UTF-16
//! code unit, as ECMAScript compares strings (not by code point, UTF-8 byte or locale).

use std::cmp::Ordering;

use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};

use super::eval::js_number;

/// How a list orders its records: a field, its direction and, for a choice, its values.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RecordOrder {
    /// The body field to order by.
    pub field: String,
    /// Largest first.
    pub descending: bool,
    /// The field's `enum`, in declared order, when it is a choice.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub choices: Option<Vec<String>>,
}

/// A record as far as ordering goes: creation time, id and body.
pub trait OrderableRecord {
    /// The record id.
    fn id(&self) -> &str;
    /// When it was created (`YYYY-MM-DDTHH:MM:SS.sssZ`, so text order is time order).
    fn created_at(&self) -> &str;
    /// The record's fields.
    fn body(&self) -> &Map<String, Value>;
}

/// Compares text as ECMAScript's `<` does: by UTF-16 code unit.
#[must_use]
pub fn compare_code_units(a: &str, b: &str) -> Ordering {
    a.encode_utf16().cmp(b.encode_utf16())
}

/// A value's rank: a number (a choice's position, `false` 0 and `true` 1) or text.
enum Rank<'a> {
    Number(f64),
    Text(&'a str),
}

fn rank<'a>(value: Option<&'a Value>, choices: Option<&[String]>) -> Option<Rank<'a>> {
    if let Some(choices) = choices {
        let text = value.and_then(Value::as_str)?;
        let index = choices.iter().position(|choice| choice == text)?;
        #[allow(clippy::cast_precision_loss)]
        let index = index as f64;
        return Some(Rank::Number(index));
    }
    match value? {
        Value::Number(number) => Some(js_number(number))
            .filter(|number| number.is_finite())
            .map(Rank::Number),
        Value::Bool(flag) => Some(Rank::Number(if *flag { 1.0 } else { 0.0 })),
        Value::String(text) => Some(Rank::Text(text)),
        _ => None,
    }
}

/// Orders two values of one record field (`None` is a missing value): values of the field's
/// type first, in their natural order (text by code unit, so dates and instants by time;
/// numbers; `false` before `true`; a choice by the position of its value in `choices`),
/// anything else (missing, `null`, another type) after them. Ascending order.
#[must_use]
pub fn compare_field_values(
    a: Option<&Value>,
    b: Option<&Value>,
    choices: Option<&[String]>,
) -> Ordering {
    match (rank(a, choices), rank(b, choices)) {
        (None, None) => Ordering::Equal,
        (None, Some(_)) => Ordering::Greater,
        (Some(_), None) => Ordering::Less,
        (Some(Rank::Number(_)), Some(Rank::Text(_))) => Ordering::Less,
        (Some(Rank::Text(_)), Some(Rank::Number(_))) => Ordering::Greater,
        (Some(Rank::Number(x)), Some(Rank::Number(y))) => {
            x.partial_cmp(&y).unwrap_or(Ordering::Equal)
        }
        (Some(Rank::Text(x)), Some(Rank::Text(y))) => compare_code_units(x, y),
    }
}

fn by_creation<R: OrderableRecord + ?Sized>(a: &R, b: &R) -> Ordering {
    compare_code_units(a.created_at(), b.created_at())
        .then_with(|| compare_code_units(a.id(), b.id()))
}

/// Compares two records for `order` (`recordComparator`): the field's values in its
/// direction, records without a value of the field's type last in either direction, ties (and
/// no order) by (`createdAt`, `id`).
#[must_use]
pub fn compare_records<R: OrderableRecord + ?Sized>(
    a: &R,
    b: &R,
    order: Option<&RecordOrder>,
) -> Ordering {
    let Some(order) = order else {
        return by_creation(a, b);
    };
    let choices = order.choices.as_deref();
    let x = a.body().get(&order.field);
    let y = b.body().get(&order.field);
    let ascending = compare_field_values(x, y, choices);
    // A value ranks before a missing one exactly when it is of the field's type.
    let present = |value| rank(value, choices).is_some();
    let compared = if order.descending && present(x) && present(y) {
        ascending.reverse()
    } else {
        ascending
    };
    compared.then_with(|| by_creation(a, b))
}

/// Sorts records for `order` (a stable sort, as `Array.prototype.toSorted`).
pub fn sort_records<R: OrderableRecord>(records: &mut [R], order: Option<&RecordOrder>) {
    records.sort_by(|a, b| compare_records(a, b, order));
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn text_orders_by_utf16_code_unit() {
        // U+FF61 is one code unit above the surrogates U+1F600 is written with, but its code
        // point (and UTF-8) is below.
        assert_eq!(
            compare_code_units("\u{ff61}", "\u{1f600}"),
            Ordering::Greater
        );
        assert_eq!("\u{ff61}".cmp("\u{1f600}"), Ordering::Less);
        assert_eq!(compare_code_units("B", "a"), Ordering::Less);
    }
}
