//! Append-only audit trail. Callers record inside the same transaction as the change, so a
//! state change and its audit event commit or roll back together.

use laravel::model::create;
use laravel::str::Uuid;
use serde_json::Value;

use crate::actions::access::{Actor, Trace};
use crate::models::AuditEvent;

/// One state change: what happened to which subject, within which scope.
#[derive(Debug, Default)]
pub struct Change<'a> {
    pub action: &'a str,
    pub subject_type: &'a str,
    pub subject_id: String,
    pub organization_id: Option<Uuid>,
    pub application_id: Option<Uuid>,
    pub environment_id: Option<Uuid>,
    pub previous: Option<Value>,
    pub current: Option<Value>,
    pub reason: Option<String>,
}

pub async fn record(actor: &Actor, trace: &Trace, change: Change<'_>) -> laravel::Result<AuditEvent> {
    create!(AuditEvent {
        organization_id: change.organization_id,
        application_id: change.application_id,
        environment_id: change.environment_id,
        actor_type: actor.kind,
        actor_id: actor.id.as_str(),
        action: change.action,
        subject_type: change.subject_type,
        subject_id: change.subject_id,
        previous: change.previous,
        current: change.current,
        reason: change.reason,
        trace_id: trace.as_str(),
        created_at: laravel::now().timestamp(),
    })
    .await
}
