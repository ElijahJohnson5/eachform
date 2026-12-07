//! Host actions from the submit routes (the TS SDK's `prepare`, `finish` and `actionProblem` in
//! `submit-handler.ts`): a button press or a form's `thenAction` calls the action through the
//! same checks, idempotency and audit as host code. Its input is built on the server from the
//! authoritative tree: literals, `slot.*` (the route context), `form.*` (the checked values) and
//! `data.*` (what the SDK resolved for the panel), never from anything else the browser sent.

use std::collections::BTreeMap;

use bytes::Bytes;
use eachform_protocol::values::{EvalScope, evaluate};
use eachform_protocol::{Expression, TriggerKind};
use http::Response;
use serde_json::{Map, Value};

use crate::actions::{
    ActionError, ActionInvocation, PreparedAction, execute_action, prepare_action,
};
use crate::browser::{PROBLEM_JSON, RouteError, json_response};
use crate::panels::Scope;
use crate::submit::{refresh, submit_response};

/// An action's input from its template.
pub(crate) fn map_input(template: &BTreeMap<String, Expression>, scope: &EvalScope<'_>) -> Value {
    Value::Object(
        template
            .iter()
            .map(|(field, expression)| (field.clone(), evaluate(expression, scope).to_json()))
            .collect(),
    )
}

/// The call of a panel control: the route's identity, trace and key, and the trigger.
pub(crate) fn panel_call<'a, H>(
    scope: &Scope<'a, H>,
    feature: &str,
    panel_id: &str,
    idempotency_key: &str,
    trigger: (TriggerKind, &str),
) -> ActionInvocation<'a, H> {
    ActionInvocation {
        context: scope.context,
        host: scope.host,
        idempotency_key: idempotency_key.to_owned(),
        trace_id: scope.trace_id.to_owned(),
        feature: Some(feature.to_owned()),
        slot: Some(scope.slot.name.to_owned()),
        panel_id: Some(panel_id.to_owned()),
        trigger: Some((trigger.0, trigger.1.to_owned())),
    }
}

/// The action's problem, with the refreshed panel when `panel` is given (`null` if it does not
/// render).
pub(crate) fn action_problem(error: &ActionError, panel: Option<Option<Value>>) -> Response<Bytes> {
    let mut details = error.to_problem_details();
    if let (Some(panel), Value::Object(members)) = (panel, &mut details) {
        members.insert("panel".to_owned(), panel.unwrap_or(Value::Null));
    }
    json_response(error.status(), &details, PROBLEM_JSON, &[])
}

/// Checks the call and runs the host's `authorize`; a refusal is the action's own problem
/// (nothing ran, so no panel).
pub(crate) async fn prepare<'a, H: Sync>(
    scope: &Scope<'a, H>,
    name: &str,
    input: &Value,
    call: ActionInvocation<'a, H>,
) -> Result<PreparedAction<'a, H>, Response<Bytes>> {
    prepare_action(scope.inner, name, input, call)
        .await
        .map_err(|error| action_problem(&error, None))
}

/// Runs the prepared action (if any) and answers with the refreshed panel; a failed action is
/// its problem with the refreshed panel (the UI's consistent view).
pub(crate) async fn finish<H: Sync>(
    scope: &Scope<'_, H>,
    value: &Value,
    prepared: Option<PreparedAction<'_, H>>,
) -> Result<Response<Bytes>, RouteError> {
    if let Some(prepared) = prepared
        && let Err(error) = execute_action(scope.inner, prepared).await
    {
        return Ok(action_problem(&error, Some(refresh(scope, value).await)));
    }
    submit_response(refresh(scope, value).await.as_ref())
}

/// An empty map, for sources an input template may not read.
pub(crate) fn no_values() -> &'static Map<String, Value> {
    static EMPTY: std::sync::OnceLock<Map<String, Value>> = std::sync::OnceLock::new();
    EMPTY.get_or_init(Map::new)
}
