//! The two kinds of step of an action sequence (ADR-0018; the TS SDK's `sequence-steps.ts`),
//! each with its authority check (run just before the step, and once for every remaining step
//! before the first one runs) and its execution:
//!
//! - **transition**: the record the runtime resolved for the step (never an id from the
//!   browser) must exist; the page's access class allows `transition` with the record's
//!   **stored** anchor; the record is at the version the browser saw and its field holds one of
//!   `from`; only that field becomes `to`, validated and written with compare-and-set. The write
//!   carries an attempt tag derived from (execution, step), so a retry recognizes its own write.
//! - **action**: input built on the server from the tree (`form.*` values, `slot.*` route
//!   context, `data.*` the SDK resolved for the page), then the host action through the same
//!   prepare/execute as every action call. The key is derived from (execution, step, input), or
//!   the key a previous attempt of the same execution journaled, so a known outcome is replayed.

use eachform_protocol::values::EvalScope;
use eachform_protocol::{
    ActionStep, ResolvedPanel, ResolvedRecord, TransitionStep, TriggerKind, UiNode, digest_json,
};
use serde_json::{Map, Value};
use sha2::{Digest, Sha256};

use crate::actions::{
    ActionError, ActionInvocation, PreparedAction, execute_action, prepare_action,
};
use crate::browser::{RouteError, route_error};
use crate::effects::hex;
use crate::panel_checks::{CheckedPanel, anchor_of, authorize_access};
use crate::panels::Scope;
use crate::server::Inner;
use crate::storage::{FeatureRecord, StorageErrorCode};
use crate::submit::{conflict, object, text};
use crate::submit_actions::map_input;
use crate::submit_audit::{SubmitTrail, audit_submit};
use crate::submit_values::{attempt_tag, same_write, storage_failure};

/// One execution of a page form's steps, as established by the page submit route.
pub(crate) struct SequenceContext<'a, H> {
    pub(crate) inner: &'a Inner<H>,
    pub(crate) scope: &'a Scope<'a, H>,
    pub(crate) value: &'a Value,
    pub(crate) panel: &'a ResolvedPanel,
    pub(crate) checked: &'a CheckedPanel<'a, H>,
    pub(crate) body: &'a Map<String, Value>,
    pub(crate) form: &'a UiNode,
    pub(crate) form_id: &'a str,
    pub(crate) trace_id: &'a str,
    /// The submitted values, checked against the form's fields.
    pub(crate) values: Map<String, Value>,
    /// The page's data as the SDK resolved it for this user at the render gate.
    pub(crate) data: Map<String, Value>,
    /// The execution id: (tenant, feature, page, form, actor, idempotency key).
    pub(crate) execution: String,
}

/// What a step's failure answers when nothing else was done (boxed: a failure travels through
/// every step's `Result`).
pub(crate) enum Answer {
    Route(Box<RouteError>),
    Action(Box<ActionError>),
}

/// Why a step did not succeed. `definite`: it did not take effect (a retry may run it);
/// otherwise its outcome is unknown.
pub(crate) struct StepFailure {
    pub(crate) code: String,
    pub(crate) definite: bool,
    pub(crate) answer: Answer,
}

impl From<RouteError> for StepFailure {
    fn from(error: RouteError) -> Self {
        Self {
            code: error.code.to_owned(),
            definite: true,
            answer: Answer::Route(Box::new(error)),
        }
    }
}

impl From<ActionError> for StepFailure {
    fn from(error: ActionError) -> Self {
        // The action store decides: these may have taken effect, so they never run again.
        Self {
            code: error.code.as_str().to_owned(),
            definite: !error.code.outcome_unknown(),
            answer: Answer::Action(Box::new(error)),
        }
    }
}

/// The first 32 hex characters of the SHA-256 of `parts`, one per line.
fn digest32(parts: &[&str]) -> String {
    let mut id = hex(&Sha256::digest(parts.join("\n").as_bytes()));
    id.truncate(32);
    id
}

// --- transition ---------------------------------------------------------------------------------

/// The record a transition step moves: the one the runtime resolved for it.
fn transition_target<'a, H>(
    context: &'a SequenceContext<'_, H>,
    step: &TransitionStep,
) -> Result<&'a ResolvedRecord, StepFailure> {
    context
        .panel
        .forms
        .get(context.form_id)
        .and_then(|form| form.steps.as_ref())
        .and_then(|steps| steps.iter().find(|s| s.id == step.id))
        .and_then(|resolved| resolved.transition.as_ref())
        .ok_or_else(|| route_error("not_found", "no record to move").into())
}

/// Reads the record and asks the access class for `transition` on its stored anchor.
pub(crate) async fn authorize_transition<H: Sync>(
    context: &SequenceContext<'_, H>,
    step: &TransitionStep,
) -> Result<FeatureRecord, StepFailure> {
    let target = transition_target(context, step)?;
    let access = context
        .checked
        .page_access(&target.collection)
        .map_err(|_| route_error("not_found", "the collection has no access class"))?;
    let store = context
        .checked
        .store
        .as_ref()
        .ok_or_else(|| route_error("unavailable", "storage is not configured"))?;
    let records = store
        .collection(&target.collection)
        .map_err(|e| storage_failure(&e, context.form))?;
    let stored = records
        .get(&target.id)
        .await
        .map_err(|e| storage_failure(&e, context.form))?
        .ok_or_else(|| route_error("not_found", "the record does not exist"))?;
    let Some(anchor) = anchor_of(&stored.body, &access.anchor) else {
        return Err(route_error("not_found", "the record has no anchor").into());
    };
    authorize_access(
        context.scope,
        &context.panel.feature,
        &target.collection,
        access,
        "transition",
        Some(anchor),
        Some(&target.id),
    )
    .await
    .map_err(|why| {
        if why.reason == "record_unauthorized" {
            route_error("forbidden", "access class refused transition")
        } else {
            route_error("unavailable", format!("access class: {}", why.reason))
        }
    })?;
    Ok(stored)
}

/// Runs a transition step on `stored` (just authorized). Returns the version written, or the
/// stored version when this execution's own write is already there.
pub(crate) async fn run_transition<H: Sync>(
    context: &SequenceContext<'_, H>,
    trail: &mut SubmitTrail,
    step: &TransitionStep,
    stored: &FeatureRecord,
    expected: u64,
) -> Result<u64, StepFailure> {
    let transition = &step.transition;
    let target = transition_target(context, step)?;
    let attempt = attempt_tag(&digest32(&[
        "eachform.sequence.transition",
        &context.execution,
        &step.id,
    ]));
    let actor_id = &context.scope.context.actor.id;
    let to = Value::String(transition.to.clone());
    let mut record = stored.body.clone();
    record.insert(transition.field.clone(), to.clone());
    trail.record = Some((target.collection.clone(), target.id.clone(), None));
    // This execution's own write, found again by a retry (whatever its journal says).
    if stored.attempt.as_deref() == Some(attempt.as_str())
        && &stored.updated_by == actor_id
        && stored.body.get(&transition.field) == Some(&to)
    {
        return Ok(stored.version);
    }
    let (scope, value) = (context.scope, context.value);
    if stored.version != expected {
        return Err(conflict(scope, value, Some(stored), Some(expected))
            .await
            .into());
    }
    let current = stored.body.get(&transition.field).and_then(Value::as_str);
    if !current.is_some_and(|current| transition.from.iter().any(|from| from == current)) {
        let log = format!("{} is not in an allowed state", transition.field);
        return Err(route_error("transition_not_allowed", log).into());
    }
    let store = context
        .checked
        .store
        .as_ref()
        .ok_or_else(|| route_error("unavailable", "storage is not configured"))?;
    let form = context.form;
    let records = store
        .collection(&target.collection)
        .map_err(|e| storage_failure(&e, form))?;
    let data = Value::Object(record.clone());
    records
        .validate(&data)
        .await
        .map_err(|e| storage_failure(&e, form))?;
    let (version, replayed) = match records
        .save(&target.id, &data, Some(expected), Some(&attempt))
        .await
    {
        Ok(written) => (written.version, false),
        Err(error) if error.code == StorageErrorCode::Conflict => {
            let now = error.current.as_deref();
            match now
                .filter(|now| same_write(Some(now), Some(expected), actor_id, &record, &attempt))
            {
                Some(now) => (now.version, true),
                None => return Err(conflict(scope, value, now, Some(expected)).await.into()),
            }
        }
        Err(error) => {
            // A write that failed for another reason may still have committed: unknown, and
            // the attempt tag settles it on the next attempt.
            let answer = storage_failure(&error, form);
            return Err(StepFailure {
                code: answer.code.to_owned(),
                definite: answer.code == "invalid_values",
                answer: Answer::Route(Box::new(answer)),
            });
        }
    };
    trail.record = Some((target.collection.clone(), target.id.clone(), Some(version)));
    let outcome = if replayed { "replayed" } else { "written" };
    audit_submit(context.inner, trail, context.trace_id, outcome, None).await;
    Ok(version)
}

// --- action -------------------------------------------------------------------------------------

/// Builds the input and runs the host's `authorize` (no effect). `key` is the one a previous
/// attempt of this execution journaled for the step, if any.
pub(crate) async fn prepare_step<'a, H: Sync>(
    context: &SequenceContext<'a, H>,
    step: &ActionStep,
    key: Option<&str>,
) -> Result<PreparedAction<'a, H>, StepFailure> {
    let scope = context.scope;
    let page_context = object(context.body, "pageContext");
    let sources = EvalScope::new(&context.data, page_context).with_form(&context.values);
    let input = map_input(&step.action.input, &sources);
    let key = key.map_or_else(
        || {
            let digest = digest_json(&input)
                .map(|d| d.as_str().to_owned())
                .unwrap_or_default();
            digest32(&[
                "eachform.sequence.action",
                &context.execution,
                &step.id,
                &digest,
            ])
        },
        str::to_owned,
    );
    let call = ActionInvocation {
        context: scope.context,
        host: scope.host,
        idempotency_key: key,
        trace_id: context.trace_id.to_owned(),
        feature: Some(context.panel.feature.clone()),
        slot: Some(text(context.body, "surface").to_owned()),
        panel_id: Some(context.panel.panel_id.clone()),
        trigger: Some((TriggerKind::Form, context.form_id.to_owned())),
    };
    Ok(prepare_action(context.inner, &step.action.name, &input, call).await?)
}

/// Runs a prepared action step at most once per key.
pub(crate) async fn run_step<H: Sync>(
    context: &SequenceContext<'_, H>,
    prepared: PreparedAction<'_, H>,
) -> Result<(), StepFailure> {
    execute_action(context.inner, prepared).await?;
    Ok(())
}
