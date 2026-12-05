use laravel::model::model;
use laravel::prelude::*;
use laravel::str::Uuid;
use laravel::time::Timestamp;
use serde::{Deserialize, Serialize};

use crate::models::DesiredState;
use crate::support::names::{CollectionOperations, Names};

/// A built revision a provider offers to the Studio tenants of one environment, with the pinned
/// synthetic data its preview renders. Offering grants nothing: publication needs an approval.
#[model]
pub struct StudioOffer {
    pub id: Uuid,
    pub environment_id: Uuid,
    pub feature_id: Uuid,
    pub build_run_id: Uuid,
    pub artifact_id: Uuid,
    pub version: String,
    pub fixtures_digest: String,
    pub catalog_digest: Option<String>,
    pub offered_by: Option<i64>,
    /// A newer build of the same feature version was offered; requests on this one go stale.
    pub superseded_at: Option<Timestamp>,
    /// A Studio draft build offered to its own tenant only (ADR-0024); `None` for provider offers.
    pub tenant_id: Option<Uuid>,
    pub candidate_id: Option<Uuid>,
    /// The feature plan a provider offer was built from, when the provider supplied it (E3-c).
    pub plan_digest: Option<String>,
    pub created_at: Timestamp,
    pub updated_at: Timestamp,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, Enum)]
#[serde(rename_all = "snake_case")]
pub enum PublicationKind {
    /// A tenant asks for an offered revision; a provider approves it.
    Publish,
    /// A tenant restores a revision this tenant had installed before (policy-decided).
    Rollback,
}

/// awaiting_approval → approved | refused | superseded | stale. Only the first is open; the
/// deployment state after an approval comes from the installation's observed state.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, Enum)]
#[serde(rename_all = "snake_case")]
pub enum PublicationState {
    AwaitingApproval,
    Approved,
    Refused,
    /// The tenant asked again (a newer request replaced this one).
    Superseded,
    /// Something it was bound to changed (build, contract, installed revision, grants).
    Stale,
}

/// A tenant's request to install one exact artifact with exact grants in its own scope.
#[model]
pub struct PublicationRequest {
    pub id: Uuid,
    pub environment_id: Uuid,
    pub tenant_id: Uuid,
    pub feature_id: Uuid,
    pub kind: PublicationKind,
    pub offer_id: Option<Uuid>,
    pub artifact_id: Uuid,
    pub base_artifact_id: Option<Uuid>,
    /// The canonical document the request and its approval are bound to (`binding_digest`).
    pub binding: serde_json::Value,
    pub binding_digest: String,
    pub state: PublicationState,
    #[serde(skip)]
    pub tenant_actor_id: String,
    pub decided_by: Option<i64>,
    pub decision_reason: Option<String>,
    pub decided_at: Option<Timestamp>,
    pub created_at: Timestamp,
    pub updated_at: Timestamp,
}

/// One desired state an installation had (append-only): what a rollback may restore.
#[model]
pub struct InstallationRevision {
    pub id: i64,
    pub installation_id: Uuid,
    pub artifact_id: Uuid,
    pub grants: Names,
    pub collections: Names,
    pub collection_operations: CollectionOperations,
    pub desired_state: DesiredState,
    pub cause: String,
    pub publication_request_id: Option<Uuid>,
    pub created_at: Timestamp,
    pub updated_at: Timestamp,
}
