//! Action sequences on page forms (ADR-0018): the `ui-tree` step types, their resolved form in a
//! `slot-resolution`, and the protocol checks that concern them (tree semantics, resolution
//! consistency, storage fit of transitions, and step outcomes in submit answers).

use std::collections::{BTreeMap, BTreeSet};

use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};

use crate::canonical::canonical_json;
use crate::compat::{Issue, IssueCode};
use crate::semantic::check_form_binding;
use crate::types::{FeatureStorage, FieldSchema, FormSubmit, ResolvedRecord, ThenAction, UiTree};

/// One step of a form's action sequence.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(untagged)]
pub enum SubmitStep {
    /// Moves one field of a record from an allowed state to a target state.
    Transition(TransitionStep),
    /// Calls a host action.
    Action(ActionStep),
}

impl SubmitStep {
    /// The step id.
    #[must_use]
    pub fn id(&self) -> &str {
        match self {
            Self::Transition(step) => &step.id,
            Self::Action(step) => &step.id,
        }
    }

    /// The host action an action step calls.
    #[must_use]
    pub fn action_name(&self) -> Option<&str> {
        match self {
            Self::Action(step) => Some(step.action.name.as_str()),
            Self::Transition(_) => None,
        }
    }
}

/// A transition step.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct TransitionStep {
    /// Step id, unique within the form.
    pub id: String,
    /// What moves.
    pub transition: RecordTransition,
}

/// Moves `field` of the record that data key `record` reads from one of `from` to `to`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RecordTransition {
    /// Data key of a record source.
    pub record: String,
    /// The record field that changes.
    pub field: String,
    /// Allowed current values.
    pub from: Vec<String>,
    /// Target value.
    pub to: String,
}

/// An action step.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ActionStep {
    /// Step id, unique within the form.
    pub id: String,
    /// The host action and its input (literals, `slot.*`, `data.*` or `form.<field>`).
    pub action: ThenAction,
}

/// One resolved step: a transition with its record, or an action by name.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ResolvedStep {
    /// Step id.
    pub id: String,
    /// The record a transition moves.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub transition: Option<ResolvedRecord>,
    /// The action an action step calls.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub action: Option<String>,
}

/// What an `action` capability changes in the host (catalog `effect`, ADR-0018).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ActionEffect {
    /// What is written and where, from the provider.
    pub description: String,
    /// Always `key`: at most once per tenant, action and idempotency key.
    pub idempotency: String,
    /// Always `false`: never in one transaction with anything else.
    pub transactional: bool,
}

/// A form input of a plan's `action` view, fed into its steps.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PlanInputField {
    /// Input name (`{ "input": <name> }` in a step).
    pub input: String,
    /// Label.
    pub label: String,
    /// Labels of enum values.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub options: Option<BTreeMap<String, String>>,
}

/// One step of a plan's `action` view.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(untagged)]
pub enum PlanStep {
    /// Moves the view's record.
    Transition {
        /// Step id.
        id: String,
        /// The move (`field`, `from`, `to`).
        transition: PlanTransition,
    },
    /// Runs a host action.
    Action {
        /// Step id.
        id: String,
        /// The action.
        action: String,
        /// Its input bindings (`const`, `context`, `field`, `record` or `input`).
        input: BTreeMap<String, Value>,
    },
}

/// The move of a plan transition step.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PlanTransition {
    /// The record field that changes.
    pub field: String,
    /// Allowed current values.
    pub from: Vec<String>,
    /// Target value.
    pub to: String,
}

/// The outcome of one step of an action sequence, in a submit answer.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct StepOutcome {
    /// Step id.
    pub id: String,
    /// `transition` or `action`.
    pub kind: String,
    /// `succeeded`, `failed`, `unknown` or `pending`.
    pub state: String,
    /// Why it failed or is unknown.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub code: Option<String>,
}

fn array(value: Option<&Value>) -> &[Value] {
    value.and_then(Value::as_array).map_or(&[], Vec::as_slice)
}

fn str_of<'a>(value: &'a Value, key: &str) -> &'a str {
    value.get(key).and_then(Value::as_str).unwrap_or("")
}

fn same_json(a: &Value, b: &Value) -> bool {
    matches!((canonical_json(a), canonical_json(b)), (Ok(a), Ok(b)) if a == b)
}

/// The `ui-tree` rules of form `id`'s `steps`: alone on its form, unique step ids, at most one
/// transition, of one of the tree's record sources, to a state not among its `from`, and every
/// binding of an action step naming a declared data key or a field of the form.
pub(crate) fn check_form_steps(
    data: &Map<String, Value>,
    id: &str,
    fields: &BTreeSet<String>,
    submit: &Value,
) -> Result<(), String> {
    for other in ["saveRecord", "createRecord", "thenAction"] {
        if submit.get(other).is_some() {
            return Err(format!("form `{id}` has steps and `{other}`"));
        }
    }
    let mut ids = BTreeSet::new();
    let mut transitions = 0_usize;
    for step in array(submit.get("steps")) {
        let step_id = str_of(step, "id");
        if !ids.insert(step_id) {
            return Err(format!("form `{id}` has two steps `{step_id}`"));
        }
        if let Some(transition) = step.get("transition") {
            transitions += 1;
            if transitions > 1 {
                return Err(format!("form `{id}` has more than one transition"));
            }
            let record = str_of(transition, "record");
            if data.get(record).and_then(|s| s.get("record")).is_none() {
                return Err(format!(
                    "form `{id}` step `{step_id}` moves `{record}`, which is not a record source"
                ));
            }
            let to = transition.get("to").unwrap_or(&Value::Null);
            if array(transition.get("from")).contains(to) {
                return Err(format!(
                    "form `{id}` step `{step_id}` moves to one of its own from states"
                ));
            }
        }
        let input = step
            .get("action")
            .and_then(|action| action.get("input"))
            .and_then(Value::as_object);
        for value in input.into_iter().flat_map(Map::values) {
            let path = value.get("bind").and_then(Value::as_str).unwrap_or("");
            if let Some(rest) = path.strip_prefix("data.") {
                let key = rest.split('.').next().unwrap_or("");
                if !data.contains_key(key) {
                    return Err(format!(
                        "binding `{path}` names undeclared data key `{key}`"
                    ));
                }
            }
            check_form_binding(id, fields, value)?;
        }
    }
    Ok(())
}

/// A form's resolved `steps` are the tree's steps in order: each transition with the record its
/// record source reads (the panel's data entry), each action by name.
pub(crate) fn check_resolved_steps(
    submit: &FormSubmit,
    resolved: &Value,
    records: &BTreeMap<&String, &Value>,
    data: &Map<String, Value>,
    at: &str,
) -> Result<(), String> {
    let steps = submit.steps.as_deref().unwrap_or_default();
    let done = array(resolved.get("steps"));
    if steps.len() != done.len() {
        return Err(format!("{at}.steps differ from the tree's form"));
    }
    for (index, (step, out)) in steps.iter().zip(done).enumerate() {
        if out.get("id").and_then(Value::as_str) != Some(step.id()) {
            return Err(format!("{at}.steps[{index}] differs from the tree's step"));
        }
        match step {
            SubmitStep::Transition(step) => {
                let key = &step.transition.record;
                let read = records
                    .contains_key(key)
                    .then(|| data.get(key))
                    .flatten()
                    .and_then(|request| request.get("record"));
                let moved = out.get("transition").unwrap_or(&Value::Null);
                if !read.is_some_and(|read| same_json(read, moved)) {
                    return Err(format!(
                        "{at}.steps[{index}].transition is not the record its source reads"
                    ));
                }
            }
            SubmitStep::Action(step) => {
                if out.get("action").and_then(Value::as_str) != Some(step.action.name.as_str()) {
                    return Err(format!(
                        "{at}.steps[{index}].action differs from the tree's step"
                    ));
                }
            }
        }
    }
    Ok(())
}

/// Step outcomes with unique ids; their states in order.
fn step_states(steps: Option<&Value>) -> Result<Vec<&str>, String> {
    let mut ids = BTreeSet::new();
    let mut states = Vec::new();
    for step in array(steps) {
        let id = str_of(step, "id");
        if !ids.insert(id) {
            return Err(format!("step `{id}` is listed twice"));
        }
        let state = str_of(step, "state");
        if step.get("code").is_some() && state != "failed" && state != "unknown" {
            return Err(format!(
                "step `{id}` has a code but is not failed or unknown"
            ));
        }
        states.push(state);
    }
    Ok(states)
}

/// `submit-problem`: `outcome` and `steps` exactly with `sequence_incomplete`; `unresolved`
/// exactly when a step is `unknown`, otherwise a succeeded and a failed step (`partial`).
pub(crate) fn check_problem_steps(problem: &Value, code: &str) -> Result<(), String> {
    let sequence = code == "sequence_incomplete";
    if sequence != problem.get("steps").is_some() || sequence != problem.get("outcome").is_some() {
        return Err(
            "`outcome` and `steps` are present exactly with sequence_incomplete".to_owned(),
        );
    }
    if sequence {
        let states = step_states(problem.get("steps"))?;
        let unresolved = states.contains(&"unknown");
        if (str_of(problem, "outcome") == "unresolved") != unresolved {
            return Err("a sequence is `unresolved` exactly when a step is `unknown`".to_owned());
        }
        if !unresolved && !(states.contains(&"succeeded") && states.contains(&"failed")) {
            return Err("a `partial` sequence has a succeeded and a failed step".to_owned());
        }
    }
    Ok(())
}

/// `submit-response`: step ids unique, every step `succeeded`.
pub(crate) fn check_response_steps(response: &Value) -> Result<(), String> {
    if step_states(response.get("steps"))?
        .iter()
        .any(|state| *state != "succeeded")
    {
        return Err("a submit-response lists only succeeded steps".to_owned());
    }
    Ok(())
}

/// A form's transition steps against the collection of the record source they move, at
/// `form.<id>.<step>`: the collection is declared (`unknown_collection`) with an `access` class
/// (`access_required`); the field is a property (`unknown_field`) of type `string`
/// (`field_type_mismatch`) that is not the anchor (`anchor_field`) and whose `enum`/`const` allow
/// every `from` and the `to` value (`option_not_allowed`).
pub(crate) fn check_transitions(
    tree: &UiTree,
    storage: &FeatureStorage,
    id: &str,
    submit: &FormSubmit,
    issues: &mut Vec<Issue>,
) {
    for step in submit.steps.iter().flatten() {
        let SubmitStep::Transition(step) = step else {
            continue;
        };
        let at = format!("form.{id}.{}", step.id);
        let transition = &step.transition;
        let Some(locator) = tree.records.get(&transition.record) else {
            continue;
        };
        let Some(collection) = storage.collections.get(&locator.collection) else {
            issues.push(Issue::new(IssueCode::UnknownCollection, at));
            continue;
        };
        if collection.access.is_none() {
            issues.push(Issue::new(IssueCode::AccessRequired, at.clone()));
        }
        let anchor = collection
            .access
            .as_ref()
            .map(|access| access.anchor.as_str());
        match collection.record.properties.get(&transition.field) {
            None => issues.push(Issue::new(IssueCode::UnknownField, at)),
            Some(FieldSchema::String {
                allowed, constant, ..
            }) => {
                if Some(transition.field.as_str()) == anchor {
                    issues.push(Issue::new(IssueCode::AnchorField, at));
                } else if !transition
                    .from
                    .iter()
                    .chain(std::iter::once(&transition.to))
                    .all(|value| {
                        allowed.as_ref().is_none_or(|values| values.contains(value))
                            && constant.as_ref().is_none_or(|constant| constant == value)
                    })
                {
                    issues.push(Issue::new(IssueCode::OptionNotAllowed, at));
                }
            }
            Some(_) => issues.push(Issue::new(IssueCode::FieldTypeMismatch, at)),
        }
    }
}
