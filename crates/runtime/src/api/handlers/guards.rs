//! `POST /v1/evaluate-guard`: guard evaluation in the sandbox, within the hook's budget.

use std::sync::Arc;
use std::time::{Duration, Instant};

use eachform_protocol::attestation::{ATTESTATION_HEADER, GuardSetMember};
use eachform_protocol::{GuardEnvelope, HookDefinition, Stage, decode};
use hyper::body::Bytes;
use hyper::header::HeaderValue;
use hyper::{Response, StatusCode};
use serde_json::Value;
use tracing::{debug, info, warn};

use super::{ResponseBody, elapsed_ms, error, json, wire_name};
use crate::api::attest::{Evaluated, enforced};
use crate::api::{Active, ApiOptions, Runtime, Serving};
use crate::installations::Installations;
use crate::sandbox::{CancelToken, GuardOutcome, Limits, UnavailableKind, evaluate_hook};

impl Runtime {
    pub(super) async fn evaluate_guard(
        &self,
        active: &Arc<Active>,
        key_id: &str,
        body: Bytes,
    ) -> Response<ResponseBody> {
        let installations = active.installations();
        let started = Instant::now();
        let envelope: GuardEnvelope = match decode(&body) {
            Ok(envelope) => envelope,
            Err(error) => {
                debug!(stage = %error.stage(), "guard envelope rejected");
                let code = if error.stage() == Stage::Limits {
                    "body_too_large"
                } else {
                    "invalid_envelope"
                };
                return self::error(StatusCode::BAD_REQUEST, code);
            }
        };
        let generation = installations.generation();
        let (outcome, guard_set) = self.evaluate(installations, &envelope, body.clone()).await;
        let wire = outcome.to_evaluation_outcome(generation, envelope.context.trace_id.as_str());
        let (kind, unavailable) = match &outcome {
            GuardOutcome::Allowed => ("allowed", None),
            GuardOutcome::Denied { .. } => ("denied", None),
            GuardOutcome::Unavailable(u) => ("unavailable", Some(u)),
        };
        info!(
            trace_id = %envelope.context.trace_id,
            hook = %envelope.hook,
            generation,
            outcome = kind,
            unavailable_kind = unavailable.map(|u| wire_name(&u.unavailability.kind)),
            unavailable_feature = unavailable.and_then(|u| u.unavailability.feature.clone()),
            reasons = match &wire {
                eachform_protocol::EvaluationOutcome::Allowed { reasons, .. }
                | eachform_protocol::EvaluationOutcome::Denied { reasons, .. }
                | eachform_protocol::EvaluationOutcome::Unavailable { reasons, .. } => reasons.len(),
            },
            elapsed_ms = elapsed_ms(started),
            "guard evaluated"
        );
        if let Some(unavailable) = unavailable {
            // Sanitized host-side diagnostic; may quote guest text, never the input.
            debug!(trace_id = %envelope.context.trace_id, detail = %unavailable.detail, "guard unavailable");
        }
        let mut response = json(StatusCode::OK, &wire);
        // The receipt a host enforcing this hook as mandatory keeps (ADR-0021). Without a guard
        // set (the request never reached the guards) there is nothing to attest.
        if let Some(guard_set) = guard_set {
            let evaluated = Evaluated {
                key_id,
                tenant: &envelope.context.tenant_id,
                hook: &envelope.hook,
                trace_id: envelope.context.trace_id.as_str(),
                request_body: &body,
                guard_set: &guard_set,
                outcome: kind,
            };
            let token = self.evaluation_attestation(active, &evaluated);
            match token.and_then(|token| HeaderValue::from_str(&token).ok()) {
                Some(value) => {
                    response.headers_mut().insert(ATTESTATION_HEADER, value);
                }
                None => {
                    warn!(trace_id = %envelope.context.trace_id, "evaluation attestation could not be sealed")
                }
            }
        }
        response
    }

    /// Evaluates the envelope; also returns the guard set the evaluation enforced, once the
    /// request got as far as choosing guards (`None` for invalid input).
    async fn evaluate(
        &self,
        installations: &Installations,
        envelope: &GuardEnvelope,
        body: Bytes,
    ) -> (GuardOutcome, Option<Vec<GuardSetMember>>) {
        let invalid = |detail: &str| {
            (
                GuardOutcome::call_unavailable(UnavailableKind::InvalidInput, detail),
                None,
            )
        };
        let context = &envelope.context;
        if context.app_id != installations.app_id()
            || context.environment != installations.environment()
        {
            return invalid("context is for another app or environment");
        }
        let Some(hook) = installations.hook(&envelope.hook) else {
            return invalid("hook is not in the contract");
        };
        if hook.version != envelope.hook_version {
            return invalid("hook version does not match the contract");
        }
        let input = Value::Object(envelope.input.clone());
        if let Err(detail) = installations.validate(&hook.input, &input) {
            return invalid(&format!("input does not match the hook schema: {detail}"));
        }
        // The host-local kill switch (`crate::killswitch`): a deny wins before anything runs; a
        // disabled feature's guards are removed.
        let kill_switch = self.kill_switch();
        let installs = installations.installations(&context.tenant_id);
        // The guards that run, without the kill switch's effective disables, and their set.
        let (guards, guard_set) = enforced(
            &kill_switch,
            installations,
            &context.tenant_id,
            &envelope.hook,
            &hook.version,
        );
        let denied = kill_switch.deny_reasons(&context.tenant_id, &envelope.hook, installs);
        if !denied.is_empty() {
            return (GuardOutcome::Denied { reasons: denied }, Some(guard_set));
        }
        if kill_switch.denies_everything() {
            // A tenant without installed features: no feature for a denial reason to name.
            return (
                GuardOutcome::call_unavailable(
                    UnavailableKind::KillSwitch,
                    "the kill switch policy was invalid at start: everything is denied",
                ),
                Some(guard_set),
            );
        }
        let limits = hook_limits(&self.inner.options, hook);

        // Per-tenant admission before the global permit (WP-P1R finding 3, `admission`): a
        // tenant's excess waits on its own gate, never in the global queue.
        let tenant = format!("{} {}", context.app_id, context.tenant_id);
        let admitted = tokio::time::timeout(limits.total_timeout, async {
            let tenant_permit = self.inner.tenant_evaluations.acquire(&tenant).await?;
            let permit = self.inner.evaluations.acquire().await.ok()?;
            Some((tenant_permit, permit))
        })
        .await;
        let Ok(Some(permit)) = admitted else {
            return (
                GuardOutcome::call_unavailable(
                    UnavailableKind::Timeout,
                    "no evaluation slot within the hook budget",
                ),
                Some(guard_set),
            );
        };
        let cancel = CancelToken::new();
        let _cancel_on_drop = CancelOnDrop(cancel.clone());
        let task =
            tokio::task::spawn_blocking(move || evaluate_hook(&guards, &body, &limits, &cancel));
        let outcome = task.await;
        drop(permit);
        let outcome = outcome.unwrap_or_else(|_| {
            GuardOutcome::call_unavailable(UnavailableKind::Trap, "evaluation task failed")
        });
        (outcome, Some(guard_set))
    }
}

/// Managed mode without a servable generation: a valid envelope gets `unavailable`
/// `snapshot_expired` (the lease ended; reported with the expired generation) or `state_unknown`
/// (no valid snapshot; generation 0). No guard runs.
pub(super) fn guard_without_state(serving: &Serving, body: &[u8]) -> Response<ResponseBody> {
    let envelope: GuardEnvelope = match decode(body) {
        Ok(envelope) => envelope,
        Err(error) => {
            let code = if error.stage() == Stage::Limits {
                "body_too_large"
            } else {
                "invalid_envelope"
            };
            return self::error(StatusCode::BAD_REQUEST, code);
        }
    };
    let (kind, generation, detail) = match serving {
        Serving::Expired(active) => (
            UnavailableKind::SnapshotExpired,
            active.installations().generation(),
            "the active snapshot's lease ended",
        ),
        _ => (
            UnavailableKind::StateUnknown,
            0,
            "no valid installation snapshot",
        ),
    };
    warn!(
        trace_id = %envelope.context.trace_id,
        hook = %envelope.hook,
        generation,
        unavailable_kind = wire_name(&kind),
        "guard unavailable: {detail}"
    );
    let outcome = GuardOutcome::call_unavailable(kind, detail);
    json(
        StatusCode::OK,
        &outcome.to_evaluation_outcome(generation, envelope.context.trace_id.as_str()),
    )
}

/// The sandbox budget for one hook: the configured limits, capped by the contract's
/// `deadlineMs` (ADR-0006: 100 ms per hook, 50 ms per guard, at most 8 guards).
fn hook_limits(options: &ApiOptions, hook: &HookDefinition) -> Limits {
    let mut limits = options.limits.clone();
    if options.contract_deadlines {
        let deadline = Duration::from_millis(u64::from(hook.deadline_ms));
        limits.total_timeout = limits.total_timeout.min(deadline);
        limits.timeout = limits.timeout.min(limits.total_timeout);
    }
    limits
}

/// Cancels the sandbox evaluation when the request future is dropped (client went away).
struct CancelOnDrop(CancelToken);

impl Drop for CancelOnDrop {
    fn drop(&mut self) {
        self.0.cancel();
    }
}

#[cfg(test)]
mod tests {
    use eachform_protocol::{FailurePolicy, HookMode};

    use super::*;

    fn hook(deadline_ms: u32) -> HookDefinition {
        HookDefinition {
            version: "1.0.0".into(),
            description: "test".into(),
            mode: HookMode::Guard,
            input: "Input".into(),
            failure_policy: FailurePolicy::Deny,
            deadline_ms,
        }
    }

    #[test]
    fn hook_budget_is_capped_by_the_contract_deadline() {
        let options = ApiOptions::default();
        let limits = hook_limits(&options, &hook(100));
        assert_eq!(limits.total_timeout, Duration::from_millis(100));
        assert_eq!(limits.timeout, Duration::from_millis(50));
        assert_eq!(limits.max_guards, 8);
        let limits = hook_limits(&options, &hook(30));
        assert_eq!(limits.total_timeout, Duration::from_millis(30));
        assert_eq!(limits.timeout, Duration::from_millis(30));
        let relaxed = ApiOptions {
            contract_deadlines: false,
            ..ApiOptions::default()
        };
        assert_eq!(
            hook_limits(&relaxed, &hook(30)).total_timeout,
            Duration::from_millis(100)
        );
    }
}
