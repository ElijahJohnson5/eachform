use laravel::model::model;
use laravel::prelude::*;
use laravel::str::Uuid;
use laravel::time::Timestamp;
use serde::{Deserialize, Serialize};

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, Enum)]
#[serde(rename_all = "snake_case")]
pub enum RuntimeState {
    Active,
    Expired,
    Unknown,
    Error,
}

/// A runtime sidecar as it last acknowledged (contracts §6).
#[model]
pub struct RuntimeInstance {
    pub id: Uuid,
    pub environment_id: Uuid,
    pub credential_id: Option<Uuid>,
    pub instance_id: String,
    pub runtime_version: String,
    pub state: RuntimeState,
    pub active_generation: Option<i64>,
    pub active_snapshot: Option<String>,
    pub previous_generation: Option<i64>,
    pub last_error: Option<serde_json::Value>,
    pub kill_switch: Option<serde_json::Value>,
    pub observed_at: Timestamp,
    pub last_seen_at: Timestamp,
    pub created_at: Timestamp,
    pub updated_at: Timestamp,
}
