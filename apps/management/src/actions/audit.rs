//! Append-only audit trail. Callers record inside the same transaction as the change, so a
//! state change and its audit event commit or roll back together.

use laravel::model::create;
use laravel::pagination::SimplePaginator;
use laravel::str::Uuid;
use serde_json::Value;

use crate::actions::access::{Actor, Member, Trace};
use crate::models::{Ability, AuditEvent};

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

/// Filters of the audit log; every one is optional.
#[derive(Debug, Default)]
pub struct Filters {
    pub application_id: Option<Uuid>,
    pub environment_id: Option<Uuid>,
    pub action: Option<String>,
    pub actor: Option<String>,
    pub trace_id: Option<String>,
}

pub const PAGE_SIZE: u64 = 50;

/// One page of the member's organization's audit log, newest first, with summaries redacted.
pub async fn search(member: &Member, filters: &Filters) -> laravel::Result<SimplePaginator<AuditEvent>> {
    member.authorize(Ability::View)?;
    let page = AuditEvent::query()
        .filter(AuditEvent::organization_id.eq(member.organization_id))
        .filter(filters.application_id.map(|id| AuditEvent::application_id.eq(id)))
        .filter(filters.environment_id.map(|id| AuditEvent::environment_id.eq(id)))
        .filter(
            filters
                .action
                .as_deref()
                .map(|action| AuditEvent::action.starts_with(action)),
        )
        .filter(filters.actor.as_deref().map(|actor| AuditEvent::actor_id.eq(actor)))
        .filter(filters.trace_id.as_deref().map(|trace| AuditEvent::trace_id.eq(trace)))
        .order_by(AuditEvent::created_at.desc())
        .order_by(AuditEvent::id.desc())
        .simple_paginate(PAGE_SIZE)
        .await?
        .with_query_string()
        .map(|mut event| {
            event.previous = event.previous.map(redact);
            event.current = event.current.map(redact);
            event
        });
    Ok(page)
}

/// Replaces values under secret-looking keys. Events record summaries only, so this is a
/// second line of defence for the UI, not the primary control.
pub fn redact(value: Value) -> Value {
    const SECRET: [&str; 6] = [
        "token",
        "secret",
        "password",
        "privatekey",
        "signature",
        "authorization",
    ];
    match value {
        Value::Object(map) => Value::Object(
            map.into_iter()
                .map(|(key, value)| {
                    let lower = key.to_ascii_lowercase();
                    if SECRET.iter().any(|secret| lower.contains(secret)) {
                        (key, Value::String("[redacted]".to_owned()))
                    } else {
                        (key, redact(value))
                    }
                })
                .collect(),
        ),
        Value::Array(items) => Value::Array(items.into_iter().map(redact).collect()),
        other => other,
    }
}
