//! One action call (the TS SDK's `prepareAction`, `executeAction` and `invokeAction`): the
//! checks and the host's `authorize` (no effect yet), then the idempotency claim, `run` and its
//! stored result. Every outcome of a registered action with JSON input is audited.

use std::future::Future;

use eachform_protocol::{TriggerKind, digest_json};
use serde_json::Value;

use super::audit::{Audited, audit};
use super::idempotency::{Claim, ClaimError, Entry, EntryState, IDEMPOTENCY_TTL_MS};
use super::{ActionCall, ActionError, ActionErrorCode, ActionRunner};
use crate::context::TrustedContext;
use crate::effects::{Either, race};
use crate::json::{MAX_JSON_DEPTH, canonical, to_json_data};
use crate::registry::RegisteredAction;
use crate::resource::Authorization;
use crate::server::Inner;

/// Largest canonical output stored for replay; a larger one is stored as `unknown`.
const MAX_STORED_OUTPUT_BYTES: usize = 64 * 1024;
/// Attempts to store a final entry before the `unknown` fallback.
const COMPLETE_ATTEMPTS: usize = 3;
/// How long a pending lease outlives the deadline of `run`.
const LEASE_MARGIN_MS: u64 = 60_000;

/// The SDK's outcome of a call (audited as the protocol's narrower outcome).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum Outcome {
    Succeeded,
    Replayed,
    Denied,
    InvalidInput,
    Conflict,
    Failed,
    TimedOut,
    Unavailable,
}

/// One call, as the SDK received it.
#[derive(Debug)]
pub(crate) struct ActionInvocation<'a, H> {
    pub(crate) context: &'a TrustedContext,
    pub(crate) host: &'a H,
    pub(crate) idempotency_key: String,
    pub(crate) trace_id: String,
    pub(crate) feature: Option<String>,
    pub(crate) slot: Option<String>,
    pub(crate) panel_id: Option<String>,
    /// The form or button that triggered the call (browser routes only).
    pub(crate) trigger: Option<(TriggerKind, String)>,
}

/// A call that passed its checks and the host's `authorize`; nothing ran yet.
#[derive(Debug)]
pub(crate) struct PreparedAction<'a, H> {
    action: &'a RegisteredAction<H>,
    runner: ActionRunner<H>,
    input: Value,
    input_digest: String,
    pub(crate) call: ActionInvocation<'a, H>,
    started: u64,
}

struct Failure {
    code: ActionErrorCode,
    outcome: Outcome,
    log: String,
}

impl Failure {
    fn new(code: ActionErrorCode, outcome: Outcome, log: impl Into<String>) -> Self {
        Self {
            code,
            outcome,
            log: log.into(),
        }
    }
}

/// Logs, audits and returns the error of a call that did not succeed.
async fn fail<H>(
    inner: &Inner<H>,
    call: &ActionInvocation<'_, H>,
    name: &str,
    identity: Option<(&str, &str)>,
    started: u64,
    failure: Failure,
) -> ActionError {
    let server_side = matches!(
        failure.outcome,
        Outcome::Failed | Outcome::TimedOut | Outcome::Unavailable
    );
    let diagnostic_id = server_side.then(|| inner.ids.diagnostic_id());
    let code = failure.code.as_str();
    if server_side {
        tracing::error!(
            trace_id = %call.trace_id,
            diagnostic_id = diagnostic_id.as_deref(),
            action = name,
            feature = call.feature.as_deref(),
            slot = call.slot.as_deref(),
            code,
            detail = %failure.log,
            "eachform.action.failed"
        );
    } else {
        tracing::info!(
            trace_id = %call.trace_id,
            action = name,
            feature = call.feature.as_deref(),
            slot = call.slot.as_deref(),
            code,
            detail = %failure.log,
            "eachform.action.refused"
        );
    }
    // An unknown action has no identity to audit.
    if let Some((version, input_digest)) = identity {
        let audited = Audited {
            action: name,
            version,
            input_digest,
            started,
            outcome: failure.outcome,
            code: Some(code),
            diagnostic_id: diagnostic_id.as_deref(),
        };
        audit(inner, call, audited).await;
    }
    ActionError {
        action: name.to_owned(),
        code: failure.code,
        trace_id: call.trace_id.clone(),
        diagnostic_id,
    }
}

/// `work` within `timeout_ms` on the deadline clock; `None` past it (the future is dropped).
async fn within<H, T>(
    inner: &Inner<H>,
    timeout_ms: u64,
    work: impl Future<Output = T>,
) -> Option<T> {
    let deadline = inner.clock.deadline_ms().saturating_add(timeout_ms);
    match race(work, inner.clock.sleep_until(deadline)).await {
        Either::Left(value) => Some(value),
        Either::Right(()) => None,
    }
}

fn is_key(key: &str) -> bool {
    key.len() == 32 && key.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
}

/// Checks the call and runs the host's `authorize`.
pub(crate) async fn prepare_action<'a, H>(
    inner: &'a Inner<H>,
    name: &str,
    raw_input: &Value,
    call: ActionInvocation<'a, H>,
) -> Result<PreparedAction<'a, H>, ActionError> {
    let started = inner.clock.unix_ms();
    let Some(action) = inner.registry.action(name) else {
        let failure = Failure::new(
            ActionErrorCode::UnknownAction,
            Outcome::InvalidInput,
            "not registered",
        );
        return Err(fail(inner, &call, name, None, started, failure).await);
    };
    let input = to_json_data(raw_input, MAX_JSON_DEPTH).ok();
    let input_digest = input
        .as_ref()
        .and_then(|value| digest_json(value).ok())
        .map(|digest| digest.as_str().to_owned());
    let version = action.version.as_str();
    let refuse = async |call: &ActionInvocation<'a, H>, failure: Failure| {
        let identity = input_digest.as_deref().map(|digest| (version, digest));
        fail(inner, call, name, identity, started, failure).await
    };
    let missing = if inner.actions.audit.is_none() {
        Some("on_audit")
    } else if inner.storage.is_none() {
        Some("storage")
    } else if action.runner.is_none() {
        Some("an action handler (action_with)")
    } else {
        None
    };
    let (Some(runner), None) = (&action.runner, missing) else {
        let log = format!(
            "{} is not configured; actions fail closed",
            missing.unwrap_or("the action")
        );
        let failure = Failure::new(
            ActionErrorCode::ActionUnavailable,
            Outcome::Unavailable,
            log,
        );
        return Err(refuse(&call, failure).await);
    };
    if !is_key(&call.idempotency_key) {
        let failure = Failure::new(
            ActionErrorCode::InvalidActionInput,
            Outcome::InvalidInput,
            "idempotency key malformed",
        );
        return Err(refuse(&call, failure).await);
    }
    let (Some(input), Some(digest)) = (input, input_digest.clone()) else {
        let failure = Failure::new(
            ActionErrorCode::InvalidActionInput,
            Outcome::InvalidInput,
            "input is not JSON",
        );
        return Err(refuse(&call, failure).await);
    };
    if let Some(problems) = action.input.check(&input) {
        let failure = Failure::new(
            ActionErrorCode::InvalidActionInput,
            Outcome::InvalidInput,
            problems.join("; "),
        );
        return Err(refuse(&call, failure).await);
    }
    let decided = {
        let host_call = host_call(&call, &input);
        within(
            inner,
            runner.timeout_ms,
            runner.handler.authorize(&host_call),
        )
        .await
    };
    let failure = match decided {
        Some(Ok(Authorization::Allow)) => None,
        Some(Ok(Authorization::Deny)) => Some(Failure::new(
            ActionErrorCode::ActionDenied,
            Outcome::Denied,
            "authorize refused",
        )),
        Some(Err(error)) => Some(Failure::new(
            ActionErrorCode::ActionFailed,
            Outcome::Failed,
            format!("authorize failed: {error}"),
        )),
        None => Some(Failure::new(
            ActionErrorCode::ActionFailed,
            Outcome::Failed,
            "authorize timed out",
        )),
    };
    if let Some(failure) = failure {
        return Err(refuse(&call, failure).await);
    }
    Ok(PreparedAction {
        action,
        runner: runner.clone(),
        input,
        input_digest: digest,
        call,
        started,
    })
}

fn host_call<'a, H>(call: &'a ActionInvocation<'_, H>, input: &'a Value) -> ActionCall<'a, H> {
    ActionCall {
        context: call.context,
        host: call.host,
        input,
        feature: call.feature.as_deref(),
        slot: call.slot.as_deref(),
        trace_id: &call.trace_id,
        idempotency_key: &call.idempotency_key,
    }
}

/// Runs a prepared call at most once per key and returns its output (or the stored one).
pub(crate) async fn execute_action<H>(
    inner: &Inner<H>,
    prepared: PreparedAction<'_, H>,
) -> Result<Value, ActionError> {
    let PreparedAction {
        action,
        runner,
        input,
        input_digest,
        call,
        started,
    } = prepared;
    let name = action.name.as_str();
    let identity = Some((action.version.as_str(), input_digest.as_str()));
    let refuse =
        async |failure: Failure| fail(inner, &call, name, identity, started, failure).await;
    let Some(storage) = &inner.storage else {
        let failure = Failure::new(
            ActionErrorCode::ActionUnavailable,
            Outcome::Unavailable,
            "storage is not configured",
        );
        return Err(refuse(failure).await);
    };
    let port = inner.actions.idempotency.port(storage);
    let tenant = call.context.tenant_id.as_str();
    let key = call.idempotency_key.as_str();
    let actor_id = call.context.actor.id.as_str();
    let now = inner.clock.unix_ms();
    let lease = now
        .saturating_add(runner.timeout_ms)
        .saturating_add(LEASE_MARGIN_MS);
    let pending = Entry::new(EntryState::Pending, actor_id, &input_digest, lease, None);
    let claim = match port.claim(tenant, name, key, &pending, now).await {
        Ok(claim) => claim,
        Err(ClaimError::Quota(log)) => {
            let code = ActionErrorCode::ActionQuotaExceeded;
            return Err(refuse(Failure::new(code, Outcome::Unavailable, log)).await);
        }
        Err(ClaimError::Store(detail)) => {
            let code = ActionErrorCode::ActionUnavailable;
            let log = format!("idempotency store {detail}");
            return Err(refuse(Failure::new(code, Outcome::Unavailable, log)).await);
        }
    };
    let version = match claim {
        Claim::Claimed(version) => version,
        Claim::Existing(entry) => {
            let refusal = if entry.actor_id != actor_id || entry.input_digest != input_digest {
                Some((
                    ActionErrorCode::IdempotencyConflict,
                    "key used with other input or by another actor",
                ))
            } else {
                match entry.state_at(inner.clock.unix_ms()) {
                    EntryState::Pending => Some((
                        ActionErrorCode::ActionInProgress,
                        "a call with this key is running",
                    )),
                    EntryState::Unknown => Some((
                        ActionErrorCode::ActionOutcomeUnknown,
                        "a call with this key may have taken effect; its result was not stored",
                    )),
                    EntryState::Completed => None,
                }
            };
            if let Some((code, log)) = refusal {
                return Err(refuse(Failure::new(code, Outcome::Conflict, log)).await);
            }
            let audited = Audited {
                action: name,
                version: &action.version,
                input_digest: &input_digest,
                started,
                outcome: Outcome::Replayed,
                code: None,
                diagnostic_id: None,
            };
            audit(inner, &call, audited).await;
            return Ok(entry.output.unwrap_or(Value::Null));
        }
    };
    let unknown_entry = || {
        let expires = inner.clock.unix_ms().saturating_add(IDEMPOTENCY_TTL_MS);
        Entry::new(EntryState::Unknown, actor_id, &input_digest, expires, None)
    };
    // Stores the call's final entry: retried a few times, then `unknown` as a last resort. If
    // even that fails, the pending lease turns into `unknown` when it runs out (never "absent").
    let finalize = async |entry: Entry, reason: &str| {
        let mut attempts = vec![entry.clone(); COMPLETE_ATTEMPTS];
        if entry.state != EntryState::Unknown {
            attempts.push(unknown_entry());
        }
        let mut detail = String::new();
        for candidate in attempts {
            match port.complete(tenant, name, key, version, &candidate).await {
                Ok(true) => {
                    if candidate.state == EntryState::Unknown {
                        tracing::error!(trace_id = %call.trace_id, action = name, reason, "eachform.action.outcome_unknown");
                    }
                    return;
                }
                Ok(false) => {
                    "the claimed entry changed".clone_into(&mut detail);
                    break;
                }
                Err(error) => detail = error,
            }
        }
        tracing::error!(
            trace_id = %call.trace_id,
            action = name,
            reason,
            fallback = "the key is unknown once its lease runs out",
            detail,
            "eachform.action.result_not_stored"
        );
    };

    let ran = {
        let host_call = host_call(&call, &input);
        within(inner, runner.timeout_ms, runner.handler.run(&host_call)).await
    };
    let result = match ran {
        // `run` may still commit: the pending lease keeps the key, then it is `unknown`.
        None => {
            let code = ActionErrorCode::ActionTimeout;
            return Err(refuse(Failure::new(code, Outcome::TimedOut, "run timed out")).await);
        }
        Some(Err(error)) => {
            if let Err(detail) = port.release(tenant, name, key, version).await {
                tracing::warn!(trace_id = %call.trace_id, action = name, detail, "eachform.action.release_failed");
            }
            let code = ActionErrorCode::ActionFailed;
            let log = format!("run failed: {error}");
            return Err(refuse(Failure::new(code, Outcome::Failed, log)).await);
        }
        Some(Ok(value)) => value,
    };
    // `run` returned: its effect may be committed from here on, whatever happens next.
    let output = match to_json_data(&result, MAX_JSON_DEPTH) {
        Ok(output) => output,
        Err(error) => {
            finalize(unknown_entry(), "output is not JSON").await;
            let log = format!("output is not JSON: {error:?}");
            let failure = Failure::new(ActionErrorCode::ActionFailed, Outcome::Failed, log);
            return Err(refuse(failure).await);
        }
    };
    if let Some(problems) = action.output.check(&output) {
        finalize(unknown_entry(), "invalid output").await;
        let log = format!("invalid output: {}", problems.join("; "));
        let failure = Failure::new(ActionErrorCode::ActionFailed, Outcome::Failed, log);
        return Err(refuse(failure).await);
    }
    // Whether an output fits storage is known only once `run` returned, so an oversized one is
    // recorded as `unknown`, never run again.
    let size = canonical(&output).map_or(usize::MAX, |bytes| bytes.len());
    if size > MAX_STORED_OUTPUT_BYTES {
        tracing::error!(
            trace_id = %call.trace_id,
            action = name,
            bytes = size,
            limit = MAX_STORED_OUTPUT_BYTES,
            "eachform.action.output_too_large"
        );
        finalize(unknown_entry(), "output too large to store").await;
    } else {
        let expires = inner.clock.unix_ms().saturating_add(IDEMPOTENCY_TTL_MS);
        let completed = Entry::new(
            EntryState::Completed,
            actor_id,
            &input_digest,
            expires,
            Some(output.clone()),
        );
        finalize(completed, "result not stored").await;
    }
    let audited = Audited {
        action: name,
        version: &action.version,
        input_digest: &input_digest,
        started,
        outcome: Outcome::Succeeded,
        code: None,
        diagnostic_id: None,
    };
    audit(inner, &call, audited).await;
    Ok(output)
}

/// Host code's call: prepare, then execute.
pub(crate) async fn invoke<'a, H>(
    inner: &'a Inner<H>,
    name: &str,
    input: &Value,
    call: ActionInvocation<'a, H>,
) -> Result<Value, ActionError> {
    let prepared = prepare_action(inner, name, input, call).await?;
    execute_action(inner, prepared).await
}
