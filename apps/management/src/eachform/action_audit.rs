//! The Console's action audit sink: every call of a host action (`features.addNote`) from a
//! feature panel, page or host code is a line in the organization's audit log, as every form
//! submit is (`submit_audit.rs`): `console.feature_action.<outcome>` with the signed-in user as
//! the actor, the organization the tenant id names, the request's trace id and the SDK's
//! protocol event (which holds the input's digest, never the input) in `current`. The SDK logs a
//! failing sink and keeps its answer.

use eachform_server::protocol::{ActionAuditEvent, ActionOutcome};
use eachform_server::{ActionAuditSink, BoxFuture, HostError};
use laravel::str::Uuid;
use serde_json::json;

use crate::actions::access::{Actor, Trace};
use crate::actions::audit;

/// The audit actions: `console.feature_action.succeeded`, `….replayed`, `….denied`,
/// `….invalid_input`, `….blocked` and `….failed`.
pub const ACTION: &str = "console.feature_action.";

#[derive(Debug, Clone, Copy)]
pub struct ConsoleActionAudit;

const fn outcome(outcome: ActionOutcome) -> &'static str {
    match outcome {
        ActionOutcome::Succeeded => "succeeded",
        ActionOutcome::Replayed => "replayed",
        ActionOutcome::Denied => "denied",
        ActionOutcome::InvalidInput => "invalid_input",
        ActionOutcome::Blocked => "blocked",
        ActionOutcome::Failed => "failed",
    }
}

impl ActionAuditSink for ConsoleActionAudit {
    fn record<'a>(&'a self, event: &'a ActionAuditEvent) -> BoxFuture<'a, Result<(), HostError>> {
        Box::pin(async move {
            let organization =
                Uuid::parse_str(&event.tenant_id).map_err(|_| HostError::from("tenant id is not an organization"))?;
            let user: i64 = event
                .actor_id
                .parse()
                .map_err(|_| HostError::from("actor id is not a user"))?;
            let action = format!("{ACTION}{}", outcome(event.outcome));
            let subject = match &event.trigger {
                Some(trigger) => format!("{}/{}", trigger.feature, event.action),
                None => event.action.clone(),
            };
            let current = serde_json::to_value(event).map_err(|error| HostError::from(error.to_string()))?;
            audit::record(
                &Actor::user(user),
                &Trace::from_header(Some(&event.trace_id)),
                audit::Change {
                    action: &action,
                    subject_type: "feature_action",
                    subject_id: subject,
                    organization_id: Some(organization),
                    current: Some(json!({ "action": current })),
                    reason: event.code.clone(),
                    ..Default::default()
                },
            )
            .await
            .map_err(|error| HostError::from(error.to_string()))?;
            Ok(())
        })
    }
}
