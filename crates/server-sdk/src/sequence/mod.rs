//! Action sequences on page forms (ADR-0018; the TS SDK's `sequence.ts`): one submit of a form
//! with `steps` is one **execution**, identified by (tenant, feature, page, form, actor,
//! idempotency key) and journaled (`journal.rs`). The browser keeps the key to retry it.
//!
//! 1. **Claim.** A new execution journals every step `pending` under a lease. A retry must come
//!    from the same actor with the same normalized input, else `idempotency_conflict` (409);
//!    while another attempt holds the lease, `sequence_in_progress` (409); a completed execution
//!    is replayed (200, nothing runs).
//! 2. **Authorize.** Every step not yet done is authorized before the first one runs, and each
//!    again just before it runs.
//! 3. **Run** steps in order, skipping those that succeeded in an earlier attempt, journaling
//!    each outcome; stop at the first that does not succeed: `failed` (definitely not done) or
//!    `unknown` (may have taken effect).
//! 4. **Answer.** All succeeded: 200 with the refreshed panel and the steps. Nothing done and
//!    the failure definite: the journal is removed and the answer is that step's own. Otherwise
//!    `sequence_incomplete` (500) with `outcome` `partial` or `unresolved`, the steps and the
//!    refreshed panel. Success is never reported before every step succeeded.

mod journal;
mod steps;

use bytes::Bytes;
use eachform_protocol::{Document, SubmitStep, digest_json, validate_value};
use http::Response;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};

use crate::actions::PreparedAction;
use crate::browser::{JSON_UTF8, PROBLEM_JSON, RouteError, json_response, route_error};
use crate::storage::{FeatureRecord, StorageService};
use crate::submit::{object, refresh, text};
use crate::submit_actions::action_problem;
use crate::submit_audit::SubmitTrail;
use crate::submit_values::{RuleScope, check_submission};
use journal::{JOURNAL_LEASE_MS, JOURNAL_TTL_MS, Journal, JournalScope, JournalStep};
pub(crate) use steps::SequenceContext;
use steps::{Answer, StepFailure, authorize_transition, prepare_step, run_step, run_transition};

/// Records one execution's journal; a lost write is logged (step keys still prevent repeats).
struct Recorder<'a, H> {
    context: &'a SequenceContext<'a, H>,
    storage: &'a StorageService,
    scope: JournalScope<'a>,
    version: Option<u64>,
    base: Journal,
}

impl<H> Recorder<'_, H> {
    /// Writes the steps; `false` when the entry changed meanwhile (another attempt took it).
    async fn save(&mut self, steps: &[JournalStep], lease: bool) -> bool {
        let now = self.context.inner.clock.unix_ms();
        #[allow(clippy::cast_precision_loss)] // unix ms fit a double exactly
        let lease_until = if lease {
            now.saturating_add(JOURNAL_LEASE_MS) as f64
        } else {
            0.0
        };
        let journal = Journal {
            lease_until,
            steps: steps.to_vec(),
            ..self.base.clone()
        };
        match journal::write(self.storage, self.scope, &journal, self.version).await {
            Ok(Some(version)) => {
                self.version = Some(version);
                true
            }
            Ok(None) => false,
            Err(detail) => {
                tracing::error!(
                    trace_id = self.context.trace_id,
                    execution = self.scope.execution,
                    detail,
                    "eachform.sequence.journal_failed"
                );
                true
            }
        }
    }

    /// Removes the entry of an execution that changed nothing.
    async fn release(&self) {
        let Some(version) = self.version else {
            return;
        };
        if let Err(detail) = journal::remove(self.storage, self.scope, version).await {
            tracing::warn!(
                trace_id = self.context.trace_id,
                detail,
                "eachform.sequence.release_failed"
            );
        }
    }
}

enum Claimed<'a, H> {
    Run(Box<Recorder<'a, H>>, Vec<JournalStep>),
    Done(Vec<JournalStep>),
}

/// Claims the execution (new, or a retry), or answers it: replayed, conflict, in progress.
async fn claim<'a, H>(
    context: &'a SequenceContext<'a, H>,
    storage: &'a StorageService,
    scope: JournalScope<'a>,
    input_digest: &str,
    steps: &[SubmitStep],
) -> Result<Claimed<'a, H>, RouteError> {
    let actor_id = &context.scope.context.actor.id;
    let panel = context.panel;
    let now = context.inner.clock.unix_ms();
    #[allow(clippy::cast_precision_loss)]
    let now_f = now as f64;
    let found = journal::read(storage, scope)
        .await
        .map_err(|detail| route_error("internal", detail))?;
    let live = found
        .as_ref()
        .map(|(journal, _)| journal)
        .filter(|journal| journal.expires_at > now_f);
    if let Some(live) = live {
        if &live.actor_id != actor_id
            || live.input_digest != input_digest
            || live.page != panel.panel_id
            || live.form != context.form_id
            || live.steps.len() != steps.len()
        {
            return Err(route_error(
                "idempotency_conflict",
                "the key was used for another submit",
            ));
        }
        if live.steps.iter().all(|step| step.state == "succeeded") {
            return Ok(Claimed::Done(live.steps.clone()));
        }
        if live.lease_until > now_f {
            return Err(route_error(
                "sequence_in_progress",
                "another attempt holds the execution",
            ));
        }
    }
    let known: Vec<JournalStep> = match live {
        Some(live) => live.steps.clone(),
        None => steps
            .iter()
            .map(|step| JournalStep {
                id: step.id().to_owned(),
                kind: if matches!(step, SubmitStep::Transition(_)) {
                    "transition"
                } else {
                    "action"
                },
                state: "pending",
                code: None,
                version: None,
                key: None,
            })
            .collect(),
    };
    #[allow(clippy::cast_precision_loss)]
    let created_at = live.map_or(now_f, |live| live.created_at);
    #[allow(clippy::cast_precision_loss)]
    let ttl = JOURNAL_TTL_MS as f64;
    let mut recorder = Recorder {
        context,
        storage,
        scope,
        version: found.as_ref().map(|(_, version)| *version),
        base: Journal {
            actor_id: actor_id.clone(),
            page: panel.panel_id.clone(),
            form: context.form_id.to_owned(),
            input_digest: input_digest.to_owned(),
            lease_until: 0.0,
            created_at,
            expires_at: created_at + ttl,
            steps: Vec::new(),
        },
    };
    if !recorder.save(&known, true).await {
        return Err(route_error(
            "sequence_in_progress",
            "another attempt claimed the execution",
        ));
    }
    Ok(Claimed::Run(Box::new(recorder), known))
}

/// A step's authority: the stored record a transition moves, or the prepared action.
enum Checked<'a, H> {
    Record(FeatureRecord),
    Action(PreparedAction<'a, H>),
}

async fn authorize<'a, H: Sync>(
    context: &SequenceContext<'a, H>,
    step: &SubmitStep,
    known: &JournalStep,
) -> Result<Checked<'a, H>, StepFailure> {
    match step {
        SubmitStep::Transition(step) => authorize_transition(context, step)
            .await
            .map(Checked::Record),
        SubmitStep::Action(step) => prepare_step(context, step, known.key.as_deref())
            .await
            .map(Checked::Action),
    }
}

fn outcomes(steps: &[JournalStep]) -> Vec<Value> {
    steps.iter().map(JournalStep::outcome).collect()
}

/// The answer once every step succeeded: the refreshed panel and the steps.
async fn completed<H: Sync>(
    context: &SequenceContext<'_, H>,
    steps: &[JournalStep],
) -> Result<Response<Bytes>, RouteError> {
    let panel = refresh(context.scope, context.value).await;
    let body = json!({ "panel": panel, "steps": outcomes(steps) });
    validate_value(Document::SubmitResponse, &body)
        .map_err(|e| route_error("internal", format!("submit-response invalid: {e}")))?;
    Ok(json_response(200, &body, JSON_UTF8, &[]))
}

/// The answer of an execution that did not complete (`sequence_incomplete`, 500).
async fn incomplete<H: Sync>(
    context: &SequenceContext<'_, H>,
    steps: &[JournalStep],
) -> Result<Response<Bytes>, RouteError> {
    let unresolved = steps.iter().any(|step| step.state == "unknown");
    let (title, detail, outcome) = if unresolved {
        (
            "Outcome unknown",
            "A step may have taken effect, but its result is unknown. It is not repeated; check \
             before trying again.",
            "unresolved",
        )
    } else {
        (
            "Partly done",
            "Some steps were done and a later one failed. Submit again to finish; done steps are \
             not repeated.",
            "partial",
        )
    };
    let panel = refresh(context.scope, context.value).await;
    let body = json!({
        "type": "about:blank",
        "title": title,
        "status": 500,
        "detail": detail,
        "code": "sequence_incomplete",
        "traceId": context.trace_id,
        "outcome": outcome,
        "steps": outcomes(steps),
        "panel": panel,
    });
    validate_value(Document::SubmitProblem, &body)
        .map_err(|e| route_error("internal", format!("submit-problem invalid: {e}")))?;
    Ok(json_response(500, &body, PROBLEM_JSON, &[]))
}

/// A step's own answer when nothing was done: a route error is returned, an action answered.
async fn refusal<H: Sync>(
    context: &SequenceContext<'_, H>,
    failure: StepFailure,
) -> Result<Response<Bytes>, RouteError> {
    match failure.answer {
        Answer::Route(error) => Err(*error),
        Answer::Action(error) => {
            let panel = refresh(context.scope, context.value).await;
            Ok(action_problem(&error, Some(panel)))
        }
    }
}

/// The render gate, the values and the expected version, then the execution: everything the
/// page submit route established, plus what the sequence needs.
pub(crate) struct SequenceRequest<'a, H> {
    pub(crate) context: SequenceContext<'a, H>,
    pub(crate) steps: &'a [SubmitStep],
}

/// Builds the sequence's context: the render gate first, then the values and the expected
/// version (required exactly when a step is a transition).
pub(crate) async fn prepare_sequence<'a, H: Sync>(
    mut context: SequenceContext<'a, H>,
    steps: &'a [SubmitStep],
) -> Result<SequenceRequest<'a, H>, RouteError> {
    let rendered = refresh(context.scope, context.value)
        .await
        .ok_or_else(|| route_error("not_found", "the page does not render for this user"))?;
    let data = rendered["data"].as_object().cloned().unwrap_or_default();
    let values = check_submission(
        context.form,
        object(context.body, "values"),
        &data,
        &RuleScope {
            slot: object(context.body, "pageContext"),
            now: rendered.get("now"),
        },
    )?
    .values;
    let has_transition = steps
        .iter()
        .any(|step| matches!(step, SubmitStep::Transition(_)));
    let expected = context.body.get("expectedVersion");
    let bad = if has_transition {
        !expected.is_some_and(Value::is_number)
    } else {
        expected.is_some()
    };
    if bad {
        return Err(route_error(
            "bad_request",
            "expectedVersion is required exactly with a transition",
        ));
    }
    context.values = values;
    context.data = data;
    context.execution = execution_of(&context);
    Ok(SequenceRequest { context, steps })
}

/// Runs a page form's action sequence (see the module comment).
pub(crate) async fn run_sequence<H: Sync>(
    request: &SequenceRequest<'_, H>,
    trail: &mut SubmitTrail,
) -> Result<Response<Bytes>, RouteError> {
    let context = &request.context;
    let steps = request.steps;
    let storage = context
        .inner
        .storage
        .as_ref()
        .ok_or_else(|| route_error("unavailable", "storage is not configured"))?;
    let expected = context.body.get("expectedVersion");
    let input_digest = digest_json(&json!({
        "values": context.values,
        "expectedVersion": expected.cloned().unwrap_or(Value::Null),
        "pageContext": object(context.body, "pageContext"),
        "steps": context.value["forms"][context.form_id]
            .get("steps")
            .cloned()
            .unwrap_or_else(|| json!([])),
    }))
    .map_err(|e| route_error("internal", e.to_string()))?;
    let expected = expected.and_then(Value::as_u64).unwrap_or(0);
    let scope = JournalScope {
        tenant_id: &context.scope.context.tenant_id,
        feature: &context.panel.feature,
        execution: &context.execution,
    };
    let (mut recorder, mut known) =
        match claim(context, storage, scope, input_digest.as_str(), steps).await? {
            Claimed::Done(done) => return completed(context, &done).await,
            Claimed::Run(recorder, known) => (recorder, known),
        };
    let log = |step: &JournalStep| {
        tracing::info!(trace_id = context.trace_id, execution = %context.execution, step = %step.id, state = step.state, code = step.code.as_deref(), "eachform.sequence.step");
    };

    let mut failed: Option<StepFailure> = None;
    let mut checked: Vec<Option<Checked<'_, H>>> = steps.iter().map(|_| None).collect();
    // 2. Authorize every remaining step before anything runs.
    for (index, step) in steps.iter().enumerate() {
        let Some(entry) = known.get(index).filter(|e| e.state != "succeeded").cloned() else {
            continue;
        };
        match authorize(context, step, &entry).await {
            Ok(check) => checked[index] = Some(check),
            Err(failure) => {
                known[index] = JournalStep {
                    state: "failed",
                    code: Some(failure.code.clone()),
                    ..entry
                };
                failed = Some(failure);
                break;
            }
        }
    }
    // 3. Run them in order, each authorized again just before it runs (the first one was).
    let mut first = true;
    for (index, step) in steps.iter().enumerate() {
        if failed.is_some() {
            break;
        }
        let Some(entry) = known.get(index).filter(|e| e.state != "succeeded").cloned() else {
            continue;
        };
        let check = if first {
            match checked[index].take() {
                Some(check) => Ok(check),
                None => authorize(context, step, &entry).await,
            }
        } else {
            authorize(context, step, &entry).await
        };
        first = false;
        let settled = JournalStep {
            state: "succeeded",
            code: None,
            ..entry.clone()
        };
        let outcome = match (step, check) {
            (_, Err(failure)) => Err(failure),
            (SubmitStep::Transition(step), Ok(Checked::Record(stored))) => {
                run_transition(context, trail, step, &stored, expected)
                    .await
                    .map(|version| JournalStep {
                        version: Some(json!(version)),
                        ..settled
                    })
            }
            (SubmitStep::Action(_), Ok(Checked::Action(prepared))) => {
                let key = prepared.call.idempotency_key.clone();
                known[index] = JournalStep {
                    key: Some(key.clone()),
                    ..entry.clone()
                };
                // The key is journaled before the action runs, so a retry uses it whatever
                // happens.
                recorder.save(&known, true).await;
                run_step(context, prepared).await.map(|()| JournalStep {
                    key: Some(key),
                    ..settled
                })
            }
            _ => Err(route_error("internal", "a step's check does not match its kind").into()),
        };
        match outcome {
            Ok(step) => known[index] = step,
            Err(failure) => {
                let current = known[index].clone();
                known[index] = JournalStep {
                    state: if failure.definite {
                        "failed"
                    } else {
                        "unknown"
                    },
                    code: Some(failure.code.clone()),
                    ..current
                };
                failed = Some(failure);
            }
        }
        log(&known[index]);
        recorder.save(&known, failed.is_none()).await;
    }

    // 4. Answer.
    if known.iter().all(|step| step.state == "succeeded") {
        recorder.save(&known, false).await;
        return completed(context, &known).await;
    }
    let nothing_done = !known
        .iter()
        .any(|step| step.state == "succeeded" || step.state == "unknown");
    if let (true, Some(failure)) = (nothing_done, failed) {
        recorder.release().await;
        return refusal(context, failure).await;
    }
    recorder.save(&known, false).await;
    tracing::warn!(
        trace_id = context.trace_id,
        execution = %context.execution,
        feature = %context.panel.feature,
        page = %context.panel.panel_id,
        "eachform.sequence.incomplete"
    );
    incomplete(context, &known).await
}

/// The execution id: (tenant, feature, page, form, actor, idempotency key), 32 hex.
fn execution_of<H>(context: &SequenceContext<'_, H>) -> String {
    let scope = context.scope;
    let seed = [
        "eachform.sequence",
        &scope.context.tenant_id,
        &context.panel.feature,
        &context.panel.panel_id,
        context.form_id,
        &scope.context.actor.id,
        text(context.body, "idempotencyKey"),
    ]
    .join("\n");
    let mut id = crate::effects::hex(&Sha256::digest(seed.as_bytes()));
    id.truncate(32);
    id
}
