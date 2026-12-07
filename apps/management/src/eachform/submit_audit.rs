//! The Console's submit audit sink: every form a feature panel or page submits (written,
//! replayed or refused) is a line in the organization's audit log, attributed like every other
//! event there: the signed-in user as the actor, the organization the tenant id names, the
//! request's trace id. The SDK logs a failing sink and keeps its answer.

use eachform_server::protocol::{SubmitAuditEvent, SubmitOutcome};
use eachform_server::{BoxFuture, HostError, SubmitAuditSink};
use laravel::str::Uuid;
use serde_json::json;

use crate::actions::access::{Actor, Trace};
use crate::actions::audit;

/// The audit actions: `console.feature_submit.written`, `….replayed` and `….refused`.
pub const ACTION: &str = "console.feature_submit.";

#[derive(Debug, Clone, Copy)]
pub struct ConsoleSubmitAudit;

fn outcome(outcome: &SubmitOutcome) -> &'static str {
    match outcome {
        SubmitOutcome::Written => "written",
        SubmitOutcome::Replayed => "replayed",
        SubmitOutcome::Refused => "refused",
    }
}

impl SubmitAuditSink for ConsoleSubmitAudit {
    fn record<'a>(&'a self, event: &'a SubmitAuditEvent) -> BoxFuture<'a, Result<(), HostError>> {
        Box::pin(async move {
            let organization =
                Uuid::parse_str(&event.tenant_id).map_err(|_| HostError::from("tenant id is not an organization"))?;
            let user: i64 = event
                .actor_id
                .parse()
                .map_err(|_| HostError::from("actor id is not a user"))?;
            let action = format!("{ACTION}{}", outcome(&event.outcome));
            let subject = match (&event.feature, &event.record) {
                (Some(feature), Some(record)) => format!("{feature}/{}/{}", record.collection, record.id),
                (Some(feature), None) => feature.clone(),
                _ => event.slot.clone(),
            };
            let current = serde_json::to_value(event).map_err(|error| HostError::from(error.to_string()))?;
            audit::record(
                &Actor::user(user),
                &Trace::from_header(Some(&event.trace_id)),
                audit::Change {
                    action: &action,
                    subject_type: "feature_record",
                    subject_id: subject,
                    organization_id: Some(organization),
                    current: Some(json!({ "submit": current })),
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
