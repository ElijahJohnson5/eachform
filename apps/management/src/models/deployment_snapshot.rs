use laravel::model::model;
use laravel::prelude::*;
use laravel::str::Uuid;
use laravel::time::Timestamp;
use serde::{Deserialize, Serialize};

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, Enum)]
#[serde(rename_all = "snake_case")]
pub enum PublishReason {
    /// Desired state changed.
    Change,
    /// Same content, new generation, to renew the lease before `notAfter`.
    Reissue,
}

/// One signed generation of an environment's installation snapshot and its index. Immutable.
#[model]
pub struct DeploymentSnapshot {
    pub id: Uuid,
    pub environment_id: Uuid,
    pub generation: i64,
    pub reason: PublishReason,
    pub snapshot_digest: String,
    pub snapshot_envelope_digest: String,
    pub index_envelope_digest: String,
    pub content_digest: String,
    pub contract_digest: String,
    pub payload: serde_json::Value,
    pub issued_at: Timestamp,
    pub not_after: Timestamp,
    pub created_at: Timestamp,
    pub updated_at: Timestamp,
}

#[model]
pub struct DeploymentSnapshotArtifact {
    pub id: i64,
    pub deployment_snapshot_id: Uuid,
    pub artifact_id: Uuid,
}
