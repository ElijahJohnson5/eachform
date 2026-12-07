//! One protocol `action-audit-event` per action call (the TS SDK's `audit` in `actions.ts`).

use eachform_protocol::{ActionAuditEvent, ActionOutcome, ActionTrigger};

use super::run::{ActionInvocation, Outcome};
use crate::server::Inner;
use crate::storage::iso_instant;

/// The audited outcome of an SDK outcome (conflicts, failures, timeouts and unavailability are
/// all `failed`, told apart by their code).
const fn audit_outcome(outcome: Outcome) -> ActionOutcome {
    match outcome {
        Outcome::Succeeded => ActionOutcome::Succeeded,
        Outcome::Replayed => ActionOutcome::Replayed,
        Outcome::Denied => ActionOutcome::Denied,
        Outcome::InvalidInput => ActionOutcome::InvalidInput,
        Outcome::Conflict | Outcome::Failed | Outcome::TimedOut | Outcome::Unavailable => {
            ActionOutcome::Failed
        }
    }
}

fn trigger_of<H>(call: &ActionInvocation<'_, H>) -> Option<ActionTrigger> {
    let (Some(feature), Some(slot), Some(panel_id), Some((kind, id))) =
        (&call.feature, &call.slot, &call.panel_id, &call.trigger)
    else {
        return None;
    };
    Some(ActionTrigger {
        feature: feature.clone(),
        slot: slot.clone(),
        panel_id: panel_id.clone(),
        kind: *kind,
        id: id.clone(),
    })
}

/// What one audited call was.
pub(super) struct Audited<'a> {
    pub(super) action: &'a str,
    pub(super) version: &'a str,
    pub(super) input_digest: &'a str,
    pub(super) started: u64,
    pub(super) outcome: Outcome,
    pub(super) code: Option<&'a str>,
    pub(super) diagnostic_id: Option<&'a str>,
}

/// Tells the host's sink. A failing sink is logged; the outcome stands (an effect may already
/// be committed).
pub(super) async fn audit<H>(
    inner: &Inner<H>,
    call: &ActionInvocation<'_, H>,
    audited: Audited<'_>,
) {
    let Some(sink) = &inner.actions.audit else {
        return;
    };
    let finished = inner.clock.unix_ms();
    let event = ActionAuditEvent {
        app_id: inner.app_id.clone(),
        environment: inner.environment.clone(),
        tenant_id: call.context.tenant_id.clone(),
        actor_id: call.context.actor.id.clone(),
        action: audited.action.to_owned(),
        action_version: audited.version.to_owned(),
        trigger: trigger_of(call),
        input_digest: audited.input_digest.to_owned(),
        idempotency_key: call.idempotency_key.clone(),
        outcome: audit_outcome(audited.outcome),
        code: audited.code.map(str::to_owned),
        trace_id: call.trace_id.clone(),
        at: iso_instant(finished),
        duration_ms: Some(finished.saturating_sub(audited.started)),
        diagnostic_id: audited.diagnostic_id.map(str::to_owned),
    };
    if let Err(error) = sink.record(&event).await {
        tracing::error!(
            trace_id = %call.trace_id,
            action = audited.action,
            outcome = ?audited.outcome,
            detail = %error,
            "eachform.action.audit_failed"
        );
    }
}
