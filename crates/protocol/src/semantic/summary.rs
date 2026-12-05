//! Aggregate queries and `summary` nodes (ADR-0036): the measures of each aggregate query, the
//! summary nodes that show them, and the `{ measures, truncated }` value a response binds to an
//! aggregate query's key. Mirrored in `packages/protocol/src/semantic-summary.ts`.

use std::collections::BTreeSet;

use serde_json::{Map, Value};

use super::{array, same_json, str_of};

/// Most groups a grouped measure returns when its query sets no `top`.
pub const DEFAULT_GROUP_TOP: u64 = 6;

/// The `aggregate` member of the query at data key `key`, when it is an aggregate query.
pub(super) fn aggregate_of<'a>(
    data: &'a Map<String, Value>,
    key: &str,
) -> Option<&'a Map<String, Value>> {
    data.get(key)?.get("query")?.get("aggregate")?.as_object()
}

/// Every aggregate query's measures: a `sum` names `field` and a `count` does not; `top` only
/// with `groupBy`.
pub(super) fn check_aggregates(data: &Map<String, Value>) -> Result<(), String> {
    for key in data.keys() {
        let Some(measures) = aggregate_of(data, key) else {
            continue;
        };
        for (name, measure) in measures {
            let at = format!("data.{key}.query.aggregate.{name}");
            match (str_of(measure, "op"), measure.get("field").is_some()) {
                ("sum", false) => return Err(format!("{at}: a sum needs `field`")),
                ("count", true) => return Err(format!("{at}: a count has no `field`")),
                _ => {}
            }
            if measure.get("top").is_some() && measure.get("groupBy").is_none() {
                return Err(format!("{at}: `top` needs `groupBy`"));
            }
        }
    }
    Ok(())
}

/// One `summary` node: its source is an aggregate query; tiles show ungrouped measures and groups
/// grouped ones, each measure once; `money` only for a sum, with `currency` (and `currency`
/// only with `money`). `used` collects the measures every summary node of the tree shows.
pub(super) fn check_summary_node(
    data: &Map<String, Value>,
    node: &Value,
    used: &mut BTreeSet<String>,
) -> Result<(), String> {
    let source = str_of(node, "source");
    let Some(measures) = aggregate_of(data, source) else {
        return Err(format!(
            "summary source `{source}` is not an aggregate query of the tree"
        ));
    };
    let tiles = array(node.get("tiles"));
    let groups = array(node.get("groups"));
    if tiles.is_empty() && groups.is_empty() {
        return Err(format!("summary of `{source}` shows no tile or group"));
    }
    for (item, grouped) in tiles
        .iter()
        .map(|tile| (tile, false))
        .chain(groups.iter().map(|group| (group, true)))
    {
        let name = str_of(item, "measure");
        let Some(measure) = measures.get(name) else {
            return Err(format!(
                "summary of `{source}` shows `{name}`, which is not one of its measures"
            ));
        };
        if !used.insert(format!("{source}.{name}")) {
            return Err(format!("summary of `{source}` shows `{name}` twice"));
        }
        if measure.get("groupBy").is_some() != grouped {
            return Err(if grouped {
                format!("summary group `{name}` shows a measure that is not grouped")
            } else {
                format!("summary tile `{name}` shows a grouped measure")
            });
        }
        let money = str_of(item, "format") == "money";
        if money && str_of(measure, "op") != "sum" {
            return Err(format!("summary `{name}`: money format is only for a sum"));
        }
        if money != item.get("currency").is_some() {
            return Err(format!(
                "summary `{name}`: `currency` goes with the money format, and only with it"
            ));
        }
    }
    Ok(())
}

fn is_number(value: Option<&Value>) -> bool {
    value.is_some_and(Value::is_number)
}

/// A response's value for aggregate query `key`: `{ measures, truncated }` with exactly the
/// query's measure keys, each `{ value }` (a number or null), grouped ones also `groups` (at most
/// `top` `{ key, value }`, keys distinct scalars or null), `otherGroups` and `otherValue`.
pub(super) fn check_aggregate_result(
    measures: &Map<String, Value>,
    value: &Value,
    at: &str,
) -> Result<(), String> {
    let shape = || format!("{at} is not an aggregate result ({{ measures, truncated }})");
    let Some(result) = value.as_object() else {
        return Err(shape());
    };
    let mut keys: Vec<&str> = result.keys().map(String::as_str).collect();
    keys.sort_unstable();
    if keys != ["measures", "truncated"] || !result["truncated"].is_boolean() {
        return Err(shape());
    }
    let Some(answered) = result["measures"].as_object() else {
        return Err(shape());
    };
    // As sets: with serde_json's `preserve_order` (Laravel Rust's builds) maps keep input order.
    let answered_keys: BTreeSet<&String> = answered.keys().collect();
    let asked_keys: BTreeSet<&String> = measures.keys().collect();
    if answered_keys != asked_keys {
        return Err(format!(
            "{at}.measures keys differ from the query's measures"
        ));
    }
    for (name, measure) in measures {
        let at = format!("{at}.measures.{name}");
        let answer = &answered[name];
        let total = answer.get("value");
        if !(is_number(total) || total.is_some_and(Value::is_null)) {
            return Err(format!("{at}.value is not a number or null"));
        }
        let Some(members) = answer.as_object() else {
            return Err(format!("{at} is not an object"));
        };
        if measure.get("groupBy").is_none() {
            if members.len() != 1 {
                return Err(format!("{at} has members other than `value`"));
            }
            continue;
        }
        if members.len() != 4
            || !is_number(members.get("otherValue"))
            || !members.get("otherGroups").is_some_and(Value::is_u64)
        {
            return Err(format!(
                "{at} is not a grouped result ({{ value, groups, otherGroups, otherValue }})"
            ));
        }
        let top = measure
            .get("top")
            .and_then(Value::as_u64)
            .unwrap_or(DEFAULT_GROUP_TOP);
        let groups = members.get("groups").and_then(Value::as_array);
        let Some(groups) = groups.filter(|groups| groups.len() as u64 <= top) else {
            return Err(format!(
                "{at}.groups is not an array of at most {top} groups"
            ));
        };
        let mut seen: Vec<&Value> = Vec::new();
        for (index, group) in groups.iter().enumerate() {
            let key = group.get("key");
            let scalar = key.is_some_and(|key| {
                key.is_null() || key.is_string() || key.is_number() || key.is_boolean()
            });
            let two = group.as_object().is_some_and(|group| group.len() == 2);
            if !scalar || !two || !is_number(group.get("value")) {
                return Err(format!("{at}.groups[{index}] is not {{ key, value }}"));
            }
            let key = key.unwrap_or(&Value::Null);
            if seen.iter().any(|other| same_json(other, key)) {
                return Err(format!("{at}.groups[{index}] repeats a key"));
            }
            seen.push(key);
        }
    }
    Ok(())
}
