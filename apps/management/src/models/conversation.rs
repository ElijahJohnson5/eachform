use laravel::model::model;
use laravel::prelude::*;
use laravel::str::Uuid;
use laravel::time::Timestamp;
use serde::{Deserialize, Serialize};

/// Where a Studio authoring conversation is (ADR-0023): no draft yet, waiting for an answer to a
/// clarifying question, or showing a draft preview.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, Enum)]
#[serde(rename_all = "snake_case")]
pub enum ConversationState {
    Open,
    Clarifying,
    Previewing,
}

/// A tenant admin refining one installed feature with Studio, pinned to the base revision it
/// started from (and, for a revision published from Studio, its lineage) and the catalog and
/// contract digests its drafts are checked against. `version`
/// counts saved turns (compare-and-set for concurrent windows).
#[model]
pub struct StudioConversation {
    pub id: Uuid,
    pub environment_id: Uuid,
    pub tenant_id: Uuid,
    pub feature_id: Uuid,
    /// The installed revision it refines; all `None` for a tenant's new feature (no base, E3-c).
    pub base_artifact_id: Option<Uuid>,
    pub base_version: Option<String>,
    pub base_artifact_digest: Option<String>,
    pub base_manifest_digest: Option<String>,
    pub catalog_digest: String,
    pub contract_digest: String,
    #[serde(skip)]
    pub tenant_actor_id: String,
    pub version: i64,
    pub state: ConversationState,
    pub author_turns: i64,
    pub draft_version: i64,
    /// For a base published from an earlier Studio conversation (ADR-0025): the draft build that
    /// produced the base artifact, and the digest of the saved plan it was built from.
    pub base_candidate_id: Option<Uuid>,
    pub base_plan_digest: Option<String>,
    pub created_at: Timestamp,
    pub updated_at: Timestamp,
}

/// One message of a conversation (append-only): the admin's request or Studio's reply.
#[model]
pub struct StudioConversationTurn {
    pub id: i64,
    pub conversation_id: Uuid,
    pub seq: i64,
    pub author: String,
    pub kind: String,
    pub body: serde_json::Value,
    pub conversation_version: i64,
    /// The turn (`StudioAuthoringTurn`) that stored it, when the browser gave one (E3-b).
    pub turn_id: Option<Uuid>,
    pub created_at: Timestamp,
    pub updated_at: Timestamp,
}

/// What made a Studio turn (E3-b): an administrator's request to the model, or a direct edit or
/// undo in the preview.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, Enum)]
#[serde(rename_all = "snake_case")]
pub enum TurnKind {
    Model,
    Edit,
}

/// Where a Studio turn is: running under a lease the host relay renews, saved once, or failed
/// (stopped, or its lease ran out).
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, Enum)]
#[serde(rename_all = "snake_case")]
pub enum TurnStatus {
    Running,
    Saved,
    Failed,
}

/// One Studio turn by its browser-made id (E3-b, ADR-0029): its lease while it runs, and once
/// saved, the operation batches it applied, the batches that undo it and its changelog.
#[model]
pub struct StudioAuthoringTurn {
    pub id: i64,
    pub conversation_id: Uuid,
    pub turn_id: Uuid,
    pub kind: TurnKind,
    pub status: TurnStatus,
    pub failure: Option<String>,
    pub lease_expires_at: Option<Timestamp>,
    pub conversation_version: Option<i64>,
    pub draft_version: Option<i64>,
    pub batches: serde_json::Value,
    pub inverse: Option<serde_json::Value>,
    pub changes: serde_json::Value,
    pub undoes: Option<Uuid>,
    pub created_at: Timestamp,
    pub updated_at: Timestamp,
}

/// A checked draft plan a conversation produced (append-only, one per draft version).
#[model]
pub struct StudioConversationDraft {
    pub id: i64,
    pub conversation_id: Uuid,
    pub version: i64,
    pub plan: serde_json::Value,
    pub plan_digest: String,
    pub manifest_digest: String,
    pub brief_digest: String,
    pub created_at: Timestamp,
    pub updated_at: Timestamp,
}
