//! A submit's values checked against the form the runtime resolved (the TS SDK's
//! `submit-values.ts`): only the form's own fields, each typed like its field; the form's rules
//! (`visibleWhen`, `requiredWhen`) evaluated over the rendered data, the slot context and the
//! request day; and storage failures mapped to the submit problems.

use eachform_protocol::values::{
    EvalScope, KindFieldSpec, form_field, is_filled, js_number, kind_value_problem,
    reference_choices, resolve_binding, value_text, walk_form_rules,
};
use eachform_protocol::{InputType, UiNode};
use serde_json::{Map, Number, Value, json};
use sha2::{Digest, Sha256};

use crate::browser::{RouteError, route_error};
use crate::storage::{FeatureRecord, StorageError, StorageErrorCode, hex};

const DEFAULT_MAX_TEXT: usize = 500;
const MAX_FIELD_ERRORS: usize = 32;

/// Accepted values and the fields a `null` clears.
#[derive(Debug, Default)]
pub(crate) struct CheckedSubmission {
    pub(crate) values: Map<String, Value>,
    pub(crate) cleared: Vec<String>,
}

fn children(node: &UiNode) -> Vec<&UiNode> {
    match node {
        UiNode::Stack { children, .. } | UiNode::Form { children, .. } => children.iter().collect(),
        UiNode::When {
            then, otherwise, ..
        } => std::iter::once(then.as_ref())
            .chain(otherwise.as_deref())
            .collect(),
        UiNode::List { item, .. } => vec![item.as_ref()],
        _ => Vec::new(),
    }
}

fn walk<'a>(node: &'a UiNode, visit: &mut impl FnMut(&'a UiNode) -> bool) -> bool {
    if visit(node) {
        return true;
    }
    children(node).into_iter().any(|child| walk(child, visit))
}

/// The form with `id`, first in document order.
pub(crate) fn find_form<'a>(root: &'a UiNode, id: &str) -> Option<&'a UiNode> {
    let mut found = None;
    walk(root, &mut |node| {
        if matches!(node, UiNode::Form { id: own, .. } if own == id) {
            found = Some(node);
        }
        found.is_some()
    });
    found
}

/// The button with `id`, first in document order.
pub(crate) fn find_button<'a>(root: &'a UiNode, id: &str) -> Option<&'a UiNode> {
    let mut found = None;
    walk(root, &mut |node| {
        if matches!(node, UiNode::Button { id: own, .. } if own == id) {
            found = Some(node);
        }
        found.is_some()
    });
    found
}

/// The names of a form's fields.
fn field_names(form: &UiNode) -> Vec<&str> {
    let mut names = Vec::new();
    walk(form, &mut |node| {
        if let Some((name, _)) = form_field(node) {
            names.push(name);
        }
        false
    });
    names
}

/// A number as JS writes it in a message (`1`, `1.5`).
fn js_text(number: &Number) -> String {
    if number.is_i64() || number.is_u64() {
        return number.to_string();
    }
    let value = js_number(number);
    if value.fract() == 0.0 && value.abs() < 1e21 {
        format!("{value:.0}")
    } else {
        format!("{value}")
    }
}

fn field_problem(node: &UiNode, value: &Value, data: &Map<String, Value>) -> Option<String> {
    if let Some(spec) = KindFieldSpec::from_node(node) {
        let choices = match node {
            UiNode::ReferenceSelect { options, .. } => {
                let empty = Map::new();
                let scope = EvalScope::new(data, &empty);
                reference_choices(
                    resolve_binding(&options.items.bind, &scope),
                    &options.value,
                    &options.label,
                )
            }
            _ => Vec::new(),
        };
        return kind_value_problem(&spec, Some(value), &choices);
    }
    match node {
        UiNode::Checkbox { .. } => {
            (!value.is_boolean()).then(|| "Must be checked or unchecked.".to_owned())
        }
        UiNode::Select { options, .. } => {
            let known = value
                .as_str()
                .is_some_and(|text| options.iter().any(|o| o.value == text));
            (!known).then(|| "Choose one of the options.".to_owned())
        }
        UiNode::Input {
            input_type: InputType::Number,
            min,
            max,
            ..
        } => {
            let Some(number) = value.as_number().filter(|n| js_number(n).is_finite()) else {
                return Some("Must be a number.".to_owned());
            };
            let given = js_number(number);
            if let Some(min) = min.as_ref().filter(|m| given < js_number(m)) {
                return Some(format!("Must be at least {}.", js_text(min)));
            }
            if let Some(max) = max.as_ref().filter(|m| given > js_number(m)) {
                return Some(format!("Must be at most {}.", js_text(max)));
            }
            None
        }
        UiNode::Input { max_length, .. } => {
            let Some(text) = value.as_str() else {
                return Some("Must be text.".to_owned());
            };
            let max = max_length.map_or(DEFAULT_MAX_TEXT, |m| {
                usize::try_from(m).unwrap_or(usize::MAX)
            });
            (text.chars().count() > max).then(|| format!("Must be at most {max} characters."))
        }
        _ => Some("Must be text.".to_owned()),
    }
}

fn clearable(node: &UiNode) -> bool {
    matches!(
        node,
        UiNode::DateInput { .. }
            | UiNode::DateTimeInput { .. }
            | UiNode::MoneyInput { .. }
            | UiNode::ReferenceSelect { .. }
    )
}

/// The rule scope: the slot context and the request day the render used.
pub(crate) struct RuleScope<'a> {
    pub(crate) slot: &'a Map<String, Value>,
    pub(crate) now: Option<&'a Value>,
}

fn invalid_values(log: String, errors: Vec<(String, String)>) -> RouteError {
    let mut extra = Map::new();
    if !errors.is_empty() {
        let errors: Vec<Value> = errors
            .into_iter()
            .take(MAX_FIELD_ERRORS)
            .map(|(field, message)| json!({"field": field, "message": message}))
            .collect();
        extra.insert("errors".to_owned(), Value::Array(errors));
    }
    route_error("invalid_values", log).with_extra(extra)
}

/// The values a form submit may write: only the form's own fields, typed like them; a shown
/// required field must be filled; a field in a branch that is not shown takes nothing.
pub(crate) fn check_submission(
    form: &UiNode,
    values: &Map<String, Value>,
    data: &Map<String, Value>,
    rules: &RuleScope<'_>,
) -> Result<CheckedSubmission, RouteError> {
    let UiNode::Form { id, children, .. } = form else {
        return Err(route_error("not_found", "not a form"));
    };
    let names = field_names(form);
    if let Some(name) = values.keys().find(|name| !names.contains(&name.as_str())) {
        return Err(invalid_values(
            format!("{name} is not a field of form {id}"),
            Vec::new(),
        ));
    }
    let mut base = EvalScope::new(data, rules.slot);
    if let Some(now) = rules.now
        && let (Some(today), Some(zone)) = (now["today"].as_str(), now["timeZone"].as_str())
    {
        base = base.with_now(eachform_protocol::values::RequestDay {
            today: today.to_owned(),
            time_zone: zone.to_owned(),
        });
    }
    let mut checked = CheckedSubmission::default();
    let mut errors: Vec<(String, String)> = Vec::new();
    let walked = walk_form_rules(children, &base, |node| {
        let Some((name, _)) = form_field(node) else {
            return Value::Null;
        };
        let Some(value) = values.get(name) else {
            return Value::Null;
        };
        if value.is_null() && clearable(node) {
            checked.cleared.push(name.to_owned());
            return Value::Null;
        }
        if let Some(message) = field_problem(node, value, data) {
            errors.push((name.to_owned(), message));
            return Value::Null;
        }
        checked.values.insert(name.to_owned(), value.clone());
        value.clone()
    });
    for name in &walked.required {
        if !is_filled(walked.values.get(name)) && !errors.iter().any(|(f, _)| f == name) {
            errors.push((name.clone(), value_text::REQUIRED.to_owned()));
        }
    }
    if !errors.is_empty() {
        let at = |field: &str| walked.shown.iter().position(|f| f == field);
        errors.sort_by_key(|(field, _)| {
            at(field).map_or(-1, |i| i64::try_from(i).unwrap_or(i64::MAX))
        });
        let names: Vec<&str> = errors.iter().map(|(f, _)| f.as_str()).collect();
        let log = format!("fields {}", names.join(", "));
        return Err(invalid_values(log, errors));
    }
    Ok(checked)
}

/// The tag a write stores for its attempt (the submit's idempotency key, hashed).
pub(crate) fn attempt_tag(idempotency_key: &str) -> String {
    hex(&Sha256::digest(
        format!("eachform.submit.attempt\n{idempotency_key}").as_bytes(),
    ))
}

/// Whether the stored record is exactly this attempt's write (a transport retry).
pub(crate) fn same_write(
    current: Option<&FeatureRecord>,
    expected: Option<u64>,
    actor_id: &str,
    body: &Map<String, Value>,
    attempt: &str,
) -> bool {
    let Some(current) = current else {
        return false;
    };
    let canonical = |map: &Map<String, Value>| crate::json::canonical(map).ok();
    current.version == expected.unwrap_or(0) + 1
        && current.updated_by == actor_id
        && current.attempt.as_deref() == Some(attempt)
        && canonical(&current.body).is_some()
        && canonical(&current.body) == canonical(body)
}

/// A storage failure as the submit problem the browser sees.
pub(crate) fn storage_failure(error: &StorageError, form: &UiNode) -> RouteError {
    match error.code {
        StorageErrorCode::InvalidRecord => {
            let names = field_names(form);
            let mut errors: Vec<(String, String)> = Vec::new();
            for (field, required) in &error.fields {
                if !names.contains(&field.as_str()) || errors.iter().any(|(f, _)| f == field) {
                    continue;
                }
                let message = if *required {
                    "This field is required."
                } else {
                    "This value is not allowed."
                };
                errors.push((field.clone(), message.to_owned()));
            }
            invalid_values("record schema".to_owned(), errors)
        }
        StorageErrorCode::RecordTooLarge => {
            invalid_values("record too large".to_owned(), Vec::new())
        }
        StorageErrorCode::RecordLimit => route_error("record_limit", error.message.clone()),
        StorageErrorCode::Busy => route_error("busy", error.message.clone()),
        StorageErrorCode::Backend => route_error("unavailable", format!("record write {error}")),
        code => route_error(
            "internal",
            format!("record {}: {}", code.as_str(), error.message),
        ),
    }
}
