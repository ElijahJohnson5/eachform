//! Guard evaluation: a host-built input snapshot, validated against the hook's schema, sent as a
//! signed `evaluate-guard` within the hook's deadline (at most 100 ms). Never errors: every
//! failure is an `unavailable` decision, which must block the operation like a denial.

use bytes::Bytes;
use eachform_protocol::{
    Document, EvaluationOutcome, GuardEnvelope, PROTOCOL_VERSION, ProtocolError, check_limits,
    decode, validate_value,
};
use serde_json::Value;

use crate::cancel::Cancellation;
use crate::context::{TrustedContext, host_context, is_trace_id};
use crate::decision::{GuardDecision, Outage, SdkUnavailableKind};
use crate::guard_fleet::receipt_of;
use crate::json::{NotJson, canonical, to_json_data};
use crate::registry::RegisteredHook;
use crate::runtime::{CallOptions, Failure, FailureKind, call_runtime_attested};
use crate::server::Inner;

/// Options of one guard call. Build it as `GuardCall { trace_id: Some(id),
/// ..GuardCall::default() }` so later options do not break your code.
#[derive(Debug, Clone, Copy, Default)]
pub struct GuardCall<'a> {
    /// A shorter deadline than the hook's, in ms.
    pub deadline_ms: Option<u64>,
    /// The caller's W3C trace id (a fresh one when absent or invalid).
    pub trace_id: Option<&'a str>,
    /// Evaluate on this guard fleet member (ADR-0021) instead of the runtime. An allowed
    /// decision then carries the member's receipt; a member's outage is never bypassed.
    pub member: Option<&'a str>,
    /// Cancels the evaluation: the decision is then `unavailable` / `cancelled`.
    pub cancel: Option<&'a Cancellation>,
}

type Unavailable = (SdkUnavailableKind, String);

const fn runtime_failure_kind(kind: FailureKind) -> SdkUnavailableKind {
    match kind {
        FailureKind::Timeout => SdkUnavailableKind::Timeout,
        FailureKind::Unreachable => SdkUnavailableKind::RuntimeUnreachable,
        FailureKind::HttpStatus => SdkUnavailableKind::RuntimeRejected,
        FailureKind::ResponseTooLarge => SdkUnavailableKind::InvalidResponse,
        FailureKind::UnauthenticatedResponse => SdkUnavailableKind::UnauthenticatedResponse,
        FailureKind::Cancelled => SdkUnavailableKind::Cancelled,
    }
}

/// The failures the installation index may bypass: the runtime is down or something in front
/// of it answered, never a runtime that decided (`installation_state_unknown` is a decision).
fn outage_kind(failure: &Failure) -> Option<&'static str> {
    match failure.kind {
        FailureKind::Unreachable => Some("runtime_unreachable"),
        FailureKind::Timeout => Some("timeout"),
        FailureKind::UnauthenticatedResponse => Some("unauthenticated_response"),
        FailureKind::HttpStatus => {
            let server_error = failure.status.is_some_and(|s| (500..=599).contains(&s));
            let state_unknown =
                failure.runtime_error.as_deref() == Some("installation_state_unknown");
            (server_error && !state_unknown).then_some("runtime_rejected")
        }
        FailureKind::ResponseTooLarge | FailureKind::Cancelled => None,
    }
}

fn effective_deadline(hook: &RegisteredHook, requested: Option<u64>) -> u64 {
    match requested {
        Some(ms) if ms > 0 => hook.deadline_ms.min(ms),
        _ => hook.deadline_ms,
    }
}

fn build_envelope<H>(
    inner: &Inner<H>,
    hook: &RegisteredHook,
    input: &Value,
    context: &TrustedContext,
    trace_id: &str,
) -> Result<Vec<u8>, Unavailable> {
    let limits = Document::GuardEnvelope.limits();
    let data = match to_json_data(input, limits.max_depth.saturating_sub(1)) {
        Ok(Value::Object(data)) => data,
        Ok(_) => {
            return Err((
                SdkUnavailableKind::InvalidInput,
                "input /: guard input must be an object".to_owned(),
            ));
        }
        Err(NotJson::TooDeep) => {
            return Err((
                SdkUnavailableKind::InputTooLarge,
                "input nesting too deep".to_owned(),
            ));
        }
        Err(NotJson::Invalid(reason)) => {
            return Err((SdkUnavailableKind::InvalidInput, format!("input {reason}")));
        }
    };
    let as_value = Value::Object(data.clone());
    if let Some(problems) = hook.input.check(&as_value) {
        return Err((
            SdkUnavailableKind::InvalidInput,
            format!("input {}", problems.join("; ")),
        ));
    }
    let envelope = GuardEnvelope {
        protocol: PROTOCOL_VERSION,
        hook: hook.name.clone(),
        hook_version: hook.version.clone(),
        context: host_context(&inner.app_id, &inner.environment, context, trace_id),
        input: data,
    };
    let value = serde_json::to_value(&envelope)
        .map_err(|e| (SdkUnavailableKind::InvalidInput, format!("envelope {e}")))?;
    validate_value(Document::GuardEnvelope, &value)
        .map_err(|e| (SdkUnavailableKind::InvalidInput, format!("envelope {e}")))?;
    let bytes = canonical(&value).map_err(|e| (SdkUnavailableKind::InvalidInput, e))?;
    check_limits(&bytes, limits)
        .map_err(|e: ProtocolError| (SdkUnavailableKind::InputTooLarge, e.to_string()))?;
    Ok(bytes)
}

async fn evaluate<H>(
    inner: &Inner<H>,
    hook_name: &str,
    input: &Value,
    context: &TrustedContext,
    call: GuardCall<'_>,
    trace_id: &str,
    started: u64,
) -> Result<GuardDecision, Unavailable> {
    let hook = inner.registry.hook(hook_name).ok_or_else(|| {
        (
            SdkUnavailableKind::NotConfigured,
            format!("hook {hook_name} is not registered"),
        )
    })?;
    let runtime = match call.member {
        None => inner.runtime.as_ref(),
        Some(member) => inner.fleet.get(member),
    };
    let runtime = runtime.ok_or_else(|| {
        let detail = call.member.map_or_else(
            || "no runtime is configured".to_owned(),
            |member| format!("guard fleet member {member} is not configured"),
        );
        (SdkUnavailableKind::NotConfigured, detail)
    })?;
    let deadline = started + effective_deadline(hook, call.deadline_ms);
    if call.cancel.is_some_and(Cancellation::is_cancelled) {
        return Err((
            SdkUnavailableKind::Cancelled,
            "aborted by caller".to_owned(),
        ));
    }
    let body = Bytes::from(build_envelope(inner, hook, input, context, trace_id)?);
    let result = call_runtime_attested(
        runtime,
        inner.clock.as_ref(),
        inner.ids.as_ref(),
        CallOptions {
            method: http::Method::POST,
            path: "/v1/evaluate-guard",
            body: Some(body.clone()),
            signed: true,
            deadline,
            max_response_bytes: Document::EvaluationOutcome.limits().max_bytes,
        },
        call.cancel,
    )
    .await;
    let (bytes, attestation) = match result {
        Ok(answer) => answer,
        Err(failure) => {
            let kind = runtime_failure_kind(failure.kind);
            // A fleet member's hook is mandatory: no outage bypass.
            let index = inner.index.as_ref().filter(|_| call.member.is_none());
            let (Some(index), Some(outage)) = (index, outage_kind(&failure)) else {
                return Err((kind, failure.detail));
            };
            return match index.check(&context.tenant_id, &hook.name) {
                Ok(generation) => {
                    tracing::warn!(
                        hook = %hook.name,
                        tenant = %context.tenant_id,
                        generation,
                        trace_id,
                        kind = outage,
                        detail = %failure.detail,
                        "eachform.guard.outage_bypass"
                    );
                    Ok(GuardDecision::OutageBypass {
                        generation,
                        trace_id: trace_id.to_owned(),
                        outage: Outage {
                            kind: outage,
                            detail: failure.detail,
                        },
                    })
                }
                Err(reason) => Err((
                    kind,
                    format!("{}; no outage bypass: {reason}", failure.detail),
                )),
            };
        }
    };
    let outcome: EvaluationOutcome = decode(&bytes).map_err(|e| {
        (
            SdkUnavailableKind::InvalidResponse,
            format!("evaluation-outcome {e}"),
        )
    })?;
    let receipt = match (&outcome, call.member) {
        (EvaluationOutcome::Allowed { .. }, Some(member)) => receipt_of(member, attestation, &body),
        _ => None,
    };
    let decision = GuardDecision::Runtime { outcome, receipt };
    if decision.trace_id() != trace_id {
        return Err((
            SdkUnavailableKind::InvalidResponse,
            "evaluation-outcome traceId does not match the request".to_owned(),
        ));
    }
    if let (Some(index), Some(generation)) = (&inner.index, decision.generation()) {
        index.observe(generation);
    }
    if inner.clock.deadline_ms() > deadline {
        return Err((
            SdkUnavailableKind::Timeout,
            "deadline elapsed while parsing".to_owned(),
        ));
    }
    Ok(decision)
}

/// Evaluates the guards installed for `hook_name`. Never errors.
pub(crate) async fn evaluate_guard<H>(
    inner: &Inner<H>,
    hook_name: &str,
    input: &Value,
    context: &TrustedContext,
    call: GuardCall<'_>,
) -> GuardDecision {
    let started = inner.clock.deadline_ms();
    let trace_id = match call.trace_id {
        Some(id) if is_trace_id(id) => id.to_owned(),
        _ => inner.ids.trace_id(),
    };
    let decision = evaluate(inner, hook_name, input, context, call, &trace_id, started)
        .await
        .unwrap_or_else(|(kind, detail)| GuardDecision::Unavailable {
            kind,
            detail,
            trace_id: trace_id.clone(),
        });
    let duration_ms = inner.clock.deadline_ms().saturating_sub(started);
    match &decision {
        GuardDecision::Unavailable { kind, detail, .. } => {
            if *kind == SdkUnavailableKind::UnauthenticatedResponse {
                tracing::error!(
                    hook = hook_name,
                    trace_id,
                    kind = kind.as_str(),
                    detail,
                    duration_ms,
                    "eachform.guard.unavailable"
                );
            } else {
                tracing::warn!(
                    hook = hook_name,
                    trace_id,
                    kind = kind.as_str(),
                    detail,
                    duration_ms,
                    "eachform.guard.unavailable"
                );
            }
        }
        decision if decision.outcome() == "unavailable" => {
            tracing::warn!(
                hook = hook_name,
                trace_id,
                duration_ms,
                "eachform.guard.unavailable"
            );
        }
        decision if decision.outcome() == "denied" => {
            tracing::info!(
                hook = hook_name,
                trace_id,
                reasons = decision.reasons().len(),
                duration_ms,
                "eachform.guard.denied"
            );
        }
        _ => tracing::debug!(
            hook = hook_name,
            trace_id,
            duration_ms,
            "eachform.guard.allowed"
        ),
    }
    decision
}

#[cfg(test)]
mod tests {
    use super::*;

    fn failure(kind: FailureKind, status: Option<u16>, error: Option<&str>) -> Failure {
        Failure {
            kind,
            detail: String::new(),
            status,
            runtime_error: error.map(str::to_owned),
        }
    }

    #[test]
    fn outages() {
        assert_eq!(
            outage_kind(&failure(FailureKind::Unreachable, None, None)),
            Some("runtime_unreachable")
        );
        assert_eq!(
            outage_kind(&failure(FailureKind::HttpStatus, Some(502), None)),
            Some("runtime_rejected")
        );
        assert_eq!(
            outage_kind(&failure(FailureKind::HttpStatus, Some(400), None)),
            None
        );
        assert_eq!(
            outage_kind(&failure(
                FailureKind::HttpStatus,
                Some(503),
                Some("installation_state_unknown")
            )),
            None
        );
        assert_eq!(
            outage_kind(&failure(FailureKind::ResponseTooLarge, None, None)),
            None
        );
    }
}
