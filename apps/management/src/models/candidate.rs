use laravel::model::model;
use laravel::prelude::*;
use laravel::str::Uuid;
use laravel::time::Timestamp;
use serde::{Deserialize, Serialize};

/// Where a Studio draft build is (ADR-0024): building, ready for review (offered to its tenant),
/// or failed with a reason.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, Enum)]
#[serde(rename_all = "snake_case")]
pub enum CandidateState {
    Building,
    Ready,
    Failed,
}

/// One build of one saved draft version of a tenant's Studio conversation, pinned to the draft's
/// plan and manifest digests, the conversation's base installation, and its catalog and contract.
#[model]
pub struct StudioCandidate {
    pub id: Uuid,
    pub environment_id: Uuid,
    pub tenant_id: Uuid,
    pub feature_id: Uuid,
    pub conversation_id: Uuid,
    pub draft_version: i64,
    pub plan_digest: String,
    pub manifest_digest: String,
    /// `None` for a draft of a tenant's new feature (no base, E3-c).
    pub base_artifact_id: Option<Uuid>,
    pub catalog_digest: String,
    pub contract_digest: String,
    pub source_digest: String,
    pub fixtures_digest: String,
    pub build_run_id: Uuid,
    pub state: CandidateState,
    pub failure_code: Option<String>,
    pub failure_message: Option<String>,
    #[serde(skip)]
    pub tenant_actor_id: String,
    pub created_at: Timestamp,
    pub updated_at: Timestamp,
}
