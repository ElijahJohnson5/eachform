//! The measures of an aggregate query (ADR-0036; the TS protocol package's `aggregate.ts`) over
//! records already filtered by the query's `where` and the viewer's access: pure, and number
//! for number what the TS SDK and the React SDK's preview compute from the same records.
//!
//! JavaScript semantics where they show: a measure's `where` is strict equality, totals are
//! doubles (a sum that is not a safe integer when every amount was integral, or not finite, is
//! `null`), groups are ordered by value (larger first), then by the canonical JSON of their key
//! (UTF-16 order, `null` last).

use std::cmp::Ordering;
use std::collections::BTreeMap;

use eachform_protocol::values::{EvalValue, js_number};
use eachform_protocol::{DEFAULT_GROUP_TOP, Literal, Measure, MeasureOp, canonical_json};
use serde_json::{Map, Value, json};

/// `Number.MAX_SAFE_INTEGER` as a double.
const MAX_SAFE: f64 = 9_007_199_254_740_991.0;

/// A number as JSON, an integral one as an integer (as `JSON.stringify` writes it).
fn number(value: f64) -> Value {
    EvalValue::Number(value).to_json()
}

/// A group key: a string, a boolean or a finite number; anything else is `null`.
fn scalar_key(value: Option<&Value>) -> Value {
    match value {
        Some(Value::String(_) | Value::Bool(_)) => value.cloned().unwrap_or(Value::Null),
        Some(Value::Number(n)) if js_number(n).is_finite() => number(js_number(n)),
        _ => Value::Null,
    }
}

/// `body[field] === literal` (present, and strictly equal).
fn equals(value: Option<&Value>, literal: &Literal) -> bool {
    match (value, literal) {
        (Some(Value::Null), Literal::Null) => true,
        (Some(Value::Bool(a)), Literal::Bool(b)) => a == b,
        (Some(Value::String(a)), Literal::String(b)) => a == b,
        (Some(Value::Number(a)), Literal::Number(b)) => js_number(a) == js_number(b),
        _ => false,
    }
}

fn matches(body: &Map<String, Value>, filter: Option<&BTreeMap<String, Literal>>) -> bool {
    filter.is_none_or(|filter| {
        filter
            .iter()
            .all(|(field, literal)| equals(body.get(field), literal))
    })
}

fn contribution(body: &Map<String, Value>, measure: &Measure) -> Option<f64> {
    if measure.op == MeasureOp::Count {
        return Some(1.0);
    }
    let field = measure.field.as_deref().unwrap_or_default();
    match body.get(field) {
        Some(Value::Number(n)) => Some(js_number(n)).filter(|v| v.is_finite()),
        _ => None,
    }
}

fn settled(total: f64, integral: bool) -> Option<f64> {
    if !total.is_finite() || (integral && total.abs() > MAX_SAFE) {
        return None;
    }
    Some(total)
}

/// The canonical JSON of a key, as UTF-16 code units (JavaScript string order).
fn sort_key(key: &Value) -> Vec<u16> {
    let bytes = canonical_json(key).unwrap_or_default();
    String::from_utf8_lossy(&bytes).encode_utf16().collect()
}

fn compare_groups(a: &(Value, f64), b: &(Value, f64)) -> Ordering {
    if a.1 != b.1 {
        return b.1.partial_cmp(&a.1).unwrap_or(Ordering::Equal);
    }
    match (a.0.is_null(), b.0.is_null()) {
        (true, true) => Ordering::Equal,
        (true, false) => Ordering::Greater,
        (false, true) => Ordering::Less,
        (false, false) => sort_key(&a.0).cmp(&sort_key(&b.0)),
    }
}

fn measure_of(measure: &Measure, bodies: &[&Map<String, Value>]) -> Value {
    let mut total = 0.0;
    let mut integral = true;
    // By the canonical JSON of the key, in first-seen order.
    let mut groups: Vec<(String, Value, f64)> = Vec::new();
    for body in bodies {
        if !matches(body, measure.filter.as_ref()) {
            continue;
        }
        let Some(amount) = contribution(body, measure) else {
            continue;
        };
        total += amount;
        integral &= amount.fract() == 0.0;
        let Some(group_by) = &measure.group_by else {
            continue;
        };
        let key = scalar_key(body.get(group_by));
        let id = String::from_utf8(canonical_json(&key).unwrap_or_default()).unwrap_or_default();
        match groups.iter_mut().find(|(seen, _, _)| *seen == id) {
            Some(group) => group.2 += amount,
            None => groups.push((id, key, amount)),
        }
    }
    let value = settled(total, integral);
    if measure.group_by.is_none() {
        return json!({ "value": value.map(number) });
    }
    let all: Vec<(Value, f64)> = groups.into_iter().map(|(_, key, v)| (key, v)).collect();
    if value.is_none() || all.iter().any(|(_, v)| settled(*v, integral).is_none()) {
        return json!({ "value": null, "groups": [], "otherGroups": 0, "otherValue": 0 });
    }
    let mut sorted = all;
    sorted.sort_by(compare_groups);
    let top =
        usize::try_from(measure.top.map_or(DEFAULT_GROUP_TOP, u64::from)).unwrap_or(usize::MAX);
    let rest = sorted.split_off(top.min(sorted.len()));
    let other: f64 = rest.iter().map(|(_, v)| v).sum();
    json!({
        "value": value.map(number),
        "groups": sorted
            .into_iter()
            .map(|(key, v)| json!({ "key": key, "value": number(v) }))
            .collect::<Vec<_>>(),
        "otherGroups": rest.len(),
        "otherValue": number(other),
    })
}

/// `{ measures, truncated }`: every measure of `aggregate`, in name order, over `bodies`.
pub(crate) fn aggregate_records(
    aggregate: &BTreeMap<String, Measure>,
    bodies: &[&Map<String, Value>],
    truncated: bool,
) -> Value {
    let measures: Map<String, Value> = aggregate
        .iter()
        .map(|(name, measure)| (name.clone(), measure_of(measure, bodies)))
        .collect();
    json!({ "measures": measures, "truncated": truncated })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn measure(value: Value) -> Measure {
        serde_json::from_value(value).unwrap_or_else(|e| panic!("{e}"))
    }

    #[test]
    fn counts_sums_and_groups_like_the_ts_sdk() {
        let bodies = [
            json!({"status": "open", "amountCents": 1000}),
            json!({"status": "open", "amountCents": 2500}),
            json!({"status": "won", "amountCents": 4000}),
            json!({"amountCents": 1.5}),
        ];
        let maps: Vec<&Map<String, Value>> = bodies.iter().filter_map(Value::as_object).collect();
        let mut aggregate = BTreeMap::new();
        aggregate.insert(
            "n".to_owned(),
            measure(json!({"op": "count", "where": {"status": "open"}})),
        );
        aggregate.insert(
            "byStatus".to_owned(),
            measure(json!({"op": "sum", "field": "amountCents", "groupBy": "status", "top": 1})),
        );
        let result = aggregate_records(&aggregate, &maps, false);
        assert_eq!(result["measures"]["n"], json!({"value": 2}));
        assert_eq!(
            result["measures"]["byStatus"],
            json!({
                "value": 7501.5,
                "groups": [{"key": "won", "value": 4000}],
                "otherGroups": 2,
                "otherValue": 3501.5
            })
        );
    }

    #[test]
    fn unsafe_integral_sums_are_null() {
        let bodies = [json!({"v": 9_007_199_254_740_991_u64}), json!({"v": 2})];
        let maps: Vec<&Map<String, Value>> = bodies.iter().filter_map(Value::as_object).collect();
        let mut aggregate = BTreeMap::new();
        aggregate.insert("s".to_owned(), measure(json!({"op": "sum", "field": "v"})));
        let result = aggregate_records(&aggregate, &maps, true);
        assert_eq!(
            result,
            json!({"measures": {"s": {"value": null}}, "truncated": true})
        );
    }
}
