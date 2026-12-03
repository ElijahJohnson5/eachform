use laravel::model::model;
use laravel::str::Uuid;
use laravel::time::Timestamp;

/// An immutable host contract bundle registered for one environment.
#[model]
pub struct ContractSnapshot {
    pub id: Uuid,
    pub environment_id: Uuid,
    pub digest: String,
    pub protocol_version: i32,
    pub bundle: serde_json::Value,
    pub registered_by: Option<i64>,
    pub created_at: Timestamp,
    pub updated_at: Timestamp,
}
