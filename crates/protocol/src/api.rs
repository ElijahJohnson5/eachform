//! Phase 3 control-plane API bodies (`/api/v1`): the build-worker lease protocol and the
//! machine API for contracts, drafts, builds, approval and installations. These have no
//! `protocol` member; the path is versioned.

use std::collections::BTreeMap;

use serde::{Deserialize, Deserializer, Serialize};

use crate::artifacts::{ArtifactDescriptor, BlobRef, BuildOutcome, BuildReport, SourceBundle};
use crate::documents::Document;
use crate::types::{ContractBundle, RecordOperation, WireDocument};

/// A member that is present is `Some`, even when its value is `null`.
fn present<'de, D: Deserializer<'de>, T: Deserialize<'de>>(
    deserializer: D,
) -> Result<Option<Option<T>>, D::Error> {
    Option::<T>::deserialize(deserializer).map(Some)
}

macro_rules! wire {
    ($type:ty, $document:ident) => {
        impl WireDocument for $type {
            const DOCUMENT: Document = Document::$document;
        }
    };
}

/// `POST /api/v1/build-worker/lease` body (`build-lease-request`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct BuildLeaseRequest {
    /// The worker's id.
    pub worker_id: String,
}
wire!(BuildLeaseRequest, BuildLeaseRequest);

/// `200` answer to a lease request (`build-lease`).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct BuildLease {
    /// Build run id (UUIDv7).
    pub build_run_id: String,
    /// Lease token (secret).
    pub lease_token: String,
    /// Lease end (`utcInstant`).
    pub lease_expires_at: String,
    /// Attempt number, from 1.
    pub attempt: u32,
    /// Application slug.
    pub app: String,
    /// Feature id.
    pub feature: String,
    /// The draft's source.
    pub source: SourceBundle,
    /// The environment's active contract.
    pub contract: ContractBundle,
    /// The provider's behavioural suites for this feature (ADR-0026), current revision per
    /// guarded hook; absent when there are none.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub suites: Vec<ProviderSuite>,
}
wire!(BuildLease, BuildLease);

/// One provider suite of a lease (ADR-0026): acceptance fixtures of one hook, owned by the
/// provider, never part of the source.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ProviderSuite {
    /// The guarded hook the cases call.
    pub hook: String,
    /// The provider's revision number of the suite, from 1.
    pub revision: u32,
    /// sha256 of the canonical fixture document.
    pub digest: String,
    /// The fixture document (`{ protocol: 1, guards: [...] }`).
    pub fixtures: serde_json::Map<String, serde_json::Value>,
}

/// `POST /api/v1/build-worker/builds/{id}/heartbeat` body (`build-heartbeat-request`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct BuildHeartbeatRequest {
    /// Lease token.
    pub lease_token: String,
}
wire!(BuildHeartbeatRequest, BuildHeartbeatRequest);

/// `200` answer to a heartbeat (`build-heartbeat-response`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct BuildHeartbeatResponse {
    /// Extended lease end (`utcInstant`).
    pub lease_expires_at: String,
}
wire!(BuildHeartbeatResponse, BuildHeartbeatResponse);

/// `POST /api/v1/build-worker/builds/{id}/complete` body (`build-complete-request`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct BuildCompleteRequest {
    /// Lease token.
    pub lease_token: String,
    /// Outcome.
    pub outcome: BuildOutcome,
    /// The artifact, exactly when the build succeeded.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub descriptor: Option<ArtifactDescriptor>,
    /// The uploaded `build-report` blob.
    pub report: BlobRef,
}
wire!(BuildCompleteRequest, BuildCompleteRequest);

/// Answer to a contract registration (`contract-registration`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ContractRegistration {
    /// Contract snapshot id (UUIDv7).
    pub id: String,
    /// Its digest.
    pub digest: String,
}
wire!(ContractRegistration, ContractRegistration);

/// Answer to a draft push (`draft-created`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct DraftCreated {
    /// Draft revision, from 1.
    pub revision: u64,
    /// Digest of the source bundle.
    pub source_digest: String,
}
wire!(DraftCreated, DraftCreated);

/// Body that starts a build (`build-request`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct BuildRequest {
    /// Environment whose active contract to build against.
    pub environment: String,
}
wire!(BuildRequest, BuildRequest);

/// Build run state.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum BuildState {
    /// Waiting for a worker.
    Queued,
    /// Leased by a worker.
    Leased,
    /// Running.
    Running,
    /// Produced an artifact.
    Succeeded,
    /// Failed.
    Failed,
    /// Cancelled.
    Cancelled,
    /// Lease lost after the maximum attempts.
    Expired,
}

/// Answer to a build request (`build-created`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct BuildCreated {
    /// Build run id (UUIDv7).
    pub build_run_id: String,
    /// Its state.
    pub state: BuildState,
}
wire!(BuildCreated, BuildCreated);

/// `GET /api/v1/builds/{id}` answer (`build-status`).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct BuildStatus {
    /// Build run id (UUIDv7).
    pub id: String,
    /// State.
    pub state: BuildState,
    /// Attempts so far.
    pub attempts: u32,
    /// Artifact digest: absent (`None`), `null` (`Some(None)`) or a digest.
    #[serde(
        default,
        deserialize_with = "present",
        skip_serializing_if = "Option::is_none"
    )]
    pub artifact_digest: Option<Option<String>>,
    /// Build report: absent, `null` or the report.
    #[serde(
        default,
        deserialize_with = "present",
        skip_serializing_if = "Option::is_none"
    )]
    pub report: Option<Option<BuildReport>>,
}
wire!(BuildStatus, BuildStatus);

/// Body that approves a build's artifact (`approve-request`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ApproveRequest {
    /// Must equal the build's artifact digest.
    pub artifact_digest: String,
    /// Digests of the provider evidence the publisher reviewed (ADR-0026); empty: the control
    /// plane uses the evidence recorded for the artifact.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub evidence: Vec<String>,
}
wire!(ApproveRequest, ApproveRequest);

/// Body that sets an installation's desired state (`installation-request`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct InstallationRequest {
    /// Approved artifact digest.
    pub artifact_digest: String,
    /// Granted permissions.
    pub grants: Vec<String>,
    /// Granted collections.
    pub collections: Vec<String>,
    /// Record operations granted per collection for page access classes (ADR-0017); absent
    /// means none.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub collection_operations: Option<BTreeMap<String, Vec<RecordOperation>>>,
}
wire!(InstallationRequest, InstallationRequest);

/// Body of a disable or rollback (`installation-change-request`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct InstallationChangeRequest {
    /// Why (audited).
    pub reason: String,
}
wire!(InstallationChangeRequest, InstallationChangeRequest);

/// Desired installation state.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum DesiredState {
    /// Installed.
    Enabled,
    /// Disabled.
    Disabled,
}

/// Who turned an installation off (ADR-0043).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum TurnedOffBy {
    /// The organization's own admin, in Studio: only they turn it on again.
    Tenant,
    /// The provider: a kill switch only the provider undoes.
    Provider,
}

/// An installation's desired and observed state (`installation-state`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct InstallationState {
    /// Installation id (UUIDv7).
    pub id: String,
    /// External tenant id.
    pub tenant: String,
    /// Feature id.
    pub feature: String,
    /// Desired artifact digest.
    pub artifact: String,
    /// Its version.
    pub version: String,
    /// Granted permissions.
    pub grants: Vec<String>,
    /// Granted collections.
    pub collections: Vec<String>,
    /// Record operations granted per collection (ADR-0017); absent means none.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub collection_operations: Option<BTreeMap<String, Vec<RecordOperation>>>,
    /// Desired state.
    pub state: DesiredState,
    /// Who turned a disabled installation off (ADR-0043); absent while enabled.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub turned_off_by: Option<TurnedOffBy>,
    /// The artifact a rollback would return to.
    pub previous_artifact: Option<String>,
    /// What runtimes last acknowledged.
    pub observed: ObservedInstallation,
}
wire!(InstallationState, InstallationState);

/// What runtimes last acknowledged for an installation (all `None` until then).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ObservedInstallation {
    /// Active generation.
    pub generation: Option<u64>,
    /// Active artifact digest.
    pub artifact: Option<String>,
    /// When (`utcInstant`).
    pub at: Option<String>,
}
