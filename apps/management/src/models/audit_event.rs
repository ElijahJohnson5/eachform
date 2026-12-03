use laravel::model::model;
use laravel::str::Uuid;
use laravel::time::Timestamp;

/// An append-only record of a state change (spec §6 Audit). Summaries only, never payloads or secrets.
#[model]
pub struct AuditEvent {
    pub id: Uuid,
    pub organization_id: Option<Uuid>,
    pub application_id: Option<Uuid>,
    pub environment_id: Option<Uuid>,
    pub actor_type: String,
    pub actor_id: String,
    pub action: String,
    pub subject_type: String,
    pub subject_id: String,
    pub previous: Option<serde_json::Value>,
    pub current: Option<serde_json::Value>,
    pub reason: Option<String>,
    pub trace_id: String,
    pub created_at: Timestamp,
}

/// A durable desired-state change awaiting publication (transactional outbox, spec §7).
#[model]
pub struct OutboxMessage {
    pub id: Uuid,
    pub environment_id: Uuid,
    pub topic: String,
    pub idempotency_key: String,
    pub payload: serde_json::Value,
    #[default]
    pub attempts: i64,
    pub delivered_at: Option<Timestamp>,
    pub created_at: Timestamp,
    pub updated_at: Timestamp,
}
