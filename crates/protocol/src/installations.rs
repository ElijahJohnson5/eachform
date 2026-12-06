//! Phase 3 managed-mode documents: installation snapshots and indexes, the local kill switch,
//! runtime acknowledgements and the health additions.

use std::collections::{BTreeMap, BTreeSet};
use std::fmt;

use serde::{Deserialize, Serialize};

use crate::artifacts::DigestRef;
use crate::canonical::digest_json;
use crate::documents::Document;
use crate::types::{FeatureManifest, HealthStatus, RecordOperation, WireDocument};

/// The environment a managed document is bound to.
#[derive(Debug, Clone, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct EnvironmentRef {
    /// Control-plane environment id.
    pub id: String,
    /// Environment name.
    pub name: String,
}

/// Desired installations of one environment at one generation, payload type
/// `eachform/installation-snapshot` (`installation-snapshot`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct InstallationSnapshot {
    /// Protocol major version (1).
    pub protocol: u32,
    /// Application slug.
    pub app: String,
    /// Environment binding.
    pub environment: EnvironmentRef,
    /// Generation, strictly increasing per environment.
    pub generation: u64,
    /// Issue time (`utcSeconds`).
    pub issued_at: String,
    /// Lease end (`utcSeconds`).
    pub not_after: String,
    /// Active contract snapshot.
    pub contract: DigestRef,
    /// Sorted, unique artifact digests the installations reference.
    pub artifacts: Vec<String>,
    /// Installations sorted by (tenant, feature).
    pub installations: Vec<SnapshotInstallation>,
}

impl WireDocument for InstallationSnapshot {
    const DOCUMENT: Document = Document::InstallationSnapshot;
}

/// One feature artifact installed for one tenant.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SnapshotInstallation {
    /// External tenant id.
    pub tenant: String,
    /// Feature id.
    pub feature: String,
    /// Artifact digest.
    pub artifact: String,
    /// Granted permissions (sorted, unique).
    pub grants: Vec<String>,
    /// Granted collections (sorted, unique).
    pub collections: Vec<String>,
    /// Record operations granted per collection for page access classes (ADR-0016, ADR-0017):
    /// keys are granted collections, lists sorted and unique. Absent (every snapshot signed
    /// before the member existed) means none, and it stays absent when re-serialized, so such a
    /// snapshot keeps its digest.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub collection_operations: Option<BTreeMap<String, Vec<RecordOperation>>>,
}

impl SnapshotInstallation {
    /// Granted record operations per collection (empty when absent).
    #[must_use]
    pub fn granted_operations(&self) -> BTreeMap<String, Vec<RecordOperation>> {
        self.collection_operations.clone().unwrap_or_default()
    }
}

/// Which tenants have guards on which hooks, payload type `eachform/installation-index`
/// (`installation-index`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct InstallationIndex {
    /// Protocol major version (1).
    pub protocol: u32,
    /// Application slug.
    pub app: String,
    /// Environment binding.
    pub environment: EnvironmentRef,
    /// Generation of the snapshot it indexes.
    pub generation: u64,
    /// Object digest of that snapshot.
    pub snapshot: String,
    /// Issue time (`utcSeconds`).
    pub issued_at: String,
    /// Lease end (`utcSeconds`).
    pub not_after: String,
    /// External tenant id → hooks with at least one guard.
    pub tenants: BTreeMap<String, TenantHooks>,
}

impl WireDocument for InstallationIndex {
    const DOCUMENT: Document = Document::InstallationIndex;
}

impl InstallationIndex {
    /// Whether `tenant` has a guard on `hook` in this generation. `false` is a proof of absence
    /// only for an index that verified under the trust root and is within its lease.
    #[must_use]
    pub fn has_guard(&self, tenant: &str, hook: &str) -> bool {
        self.tenants
            .get(tenant)
            .is_some_and(|entry| entry.hooks.iter().any(|name| name == hook))
    }

    /// Whether `tenant` has an installed UI tree in `slot` (also a replaceable region, ADR-0031).
    /// `false` is a proof of absence only for an index that verified under the trust root and is
    /// within its lease.
    #[must_use]
    pub fn has_panel(&self, tenant: &str, slot: &str) -> bool {
        self.tenants
            .get(tenant)
            .is_some_and(|entry| entry.slots.iter().any(|name| name == slot))
    }
}

/// The guarded hooks and occupied slots of one tenant.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct TenantHooks {
    /// Hooks with a guard, sorted and unique (omitted when empty).
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub hooks: Vec<String>,
    /// Slots with an installed UI tree, sorted and unique (omitted when empty).
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub slots: Vec<String>,
}

/// Why [`installation_index_for`] could not build an index.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum IndexError {
    /// No manifest was given for an artifact the snapshot references.
    MissingManifest {
        /// The artifact digest.
        artifact: String,
    },
    /// The snapshot could not be canonicalized (not a valid document).
    Canonicalize(String),
}

impl fmt::Display for IndexError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::MissingManifest { artifact } => write!(f, "no manifest for artifact {artifact}"),
            Self::Canonicalize(message) => write!(f, "snapshot: {message}"),
        }
    }
}

impl std::error::Error for IndexError {}

/// Builds the installation index of `snapshot`: for each tenant, the hooks that any of its
/// installed artifacts has a guard for (the keys of the manifest's `logic`) and the slots any of
/// them has a UI tree in (the keys of its `ui`; also replaceable regions, ADR-0031). `manifests`
/// maps artifact digest → that artifact's built manifest. The index copies the snapshot's app,
/// environment, generation, `issuedAt` and `notAfter`, and binds to it by object digest.
///
/// # Errors
///
/// [`IndexError::MissingManifest`] when an installed artifact has no manifest in `manifests`.
pub fn installation_index_for(
    snapshot: &InstallationSnapshot,
    manifests: &BTreeMap<String, FeatureManifest>,
) -> Result<InstallationIndex, IndexError> {
    let digest = digest_json(snapshot).map_err(|err| IndexError::Canonicalize(err.to_string()))?;
    let mut tenants: BTreeMap<String, (BTreeSet<String>, BTreeSet<String>)> = BTreeMap::new();
    for installation in &snapshot.installations {
        let manifest =
            manifests
                .get(&installation.artifact)
                .ok_or_else(|| IndexError::MissingManifest {
                    artifact: installation.artifact.clone(),
                })?;
        if manifest.logic.is_empty() && manifest.ui.is_empty() {
            continue;
        }
        let (hooks, slots) = tenants.entry(installation.tenant.clone()).or_default();
        hooks.extend(manifest.logic.keys().cloned());
        slots.extend(manifest.ui.keys().cloned());
    }
    Ok(InstallationIndex {
        protocol: snapshot.protocol,
        app: snapshot.app.clone(),
        environment: snapshot.environment.clone(),
        generation: snapshot.generation,
        snapshot: digest.as_str().to_owned(),
        issued_at: snapshot.issued_at.clone(),
        not_after: snapshot.not_after.clone(),
        tenants: tenants
            .into_iter()
            .map(|(tenant, (hooks, slots))| {
                let entry = TenantHooks {
                    hooks: hooks.into_iter().collect(),
                    slots: slots.into_iter().collect(),
                };
                (tenant, entry)
            })
            .collect(),
    })
}

/// Host-local kill switch, `eachform.policy.json` (`kill-switch-policy`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct KillSwitchPolicy {
    /// Protocol major version (1).
    pub protocol: u32,
    /// Guard invocations forced to `denied` (reason code `kill_switch`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub deny: Option<Vec<DenyEntry>>,
    /// Features whose UI is hidden and whose guards are removed.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub disable: Option<Vec<DisableEntry>>,
}

impl WireDocument for KillSwitchPolicy {
    const DOCUMENT: Document = Document::KillSwitchPolicy;
}

/// One `deny` entry; an absent tenant or hook matches all.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct DenyEntry {
    /// Feature id.
    pub feature: String,
    /// External tenant id, or all tenants.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tenant: Option<String>,
    /// Hook name, or all hooks.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub hook: Option<String>,
    /// Operator's note.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
}

/// One `disable` entry; an absent tenant matches all.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct DisableEntry {
    /// Feature id.
    pub feature: String,
    /// External tenant id, or all tenants.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tenant: Option<String>,
    /// `Some(true)` confirms removing required guards (the only allowed value).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub override_required: Option<bool>,
    /// Why (logged with the privileged action).
    pub reason: String,
}

/// Runtime acknowledgement, runtime → control plane (`runtime-ack`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RuntimeAck {
    /// Protocol major version (1).
    pub protocol: u32,
    /// Stable instance id.
    pub instance_id: String,
    /// Runtime semver.
    pub runtime_version: String,
    /// What the runtime runs now.
    pub state: RuntimeState,
    /// Active generation (with `active_snapshot`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub active_generation: Option<u64>,
    /// Object digest of the active snapshot.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub active_snapshot: Option<String>,
    /// Generation active before it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub previous_generation: Option<u64>,
    /// Last failure.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_error: Option<AckError>,
    /// Local kill switch in force.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub kill_switch: Option<KillSwitchStatus>,
    /// When the runtime observed this state (`utcSeconds`).
    pub observed_at: String,
}

impl WireDocument for RuntimeAck {
    const DOCUMENT: Document = Document::RuntimeAck;
}

/// Managed runtime state in an ack.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum RuntimeState {
    /// A snapshot is active and within its lease.
    Active,
    /// The active snapshot's lease ended; required guards fail closed.
    Expired,
    /// No valid snapshot; everything fails closed.
    Unknown,
    /// The last sync or activation failed.
    Error,
}

/// The last failure reported in an ack.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct AckError {
    /// Error code, e.g. `signature_invalid`.
    pub code: String,
    /// Plain-text detail.
    pub message: String,
    /// Generation it concerned.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub generation: Option<u64>,
}

/// The local kill switch in force.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct KillSwitchStatus {
    /// Digest of the policy document.
    pub digest: String,
    /// Number of `deny` plus `disable` entries.
    pub entries: u64,
}

/// How the runtime gets its installations.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum RuntimeMode {
    /// `eachform.local.json`.
    Local,
    /// Signed snapshots from the control plane.
    Managed,
}

/// Snapshot state in a health response.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum HealthState {
    /// Within the lease (or local mode).
    Active,
    /// Lease ended.
    Expired,
    /// Nothing loaded.
    Unknown,
}

/// `GET /v1/health` with the Phase 3 members (`runtime-health`).
///
/// [`crate::RuntimeHealth`] is the Phase 1/2 shape without `mode`, `state` and `notAfter`; it
/// stays for the local-mode runtime until P3-R moves to this type.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(
    tag = "installationState",
    rename_all = "snake_case",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
pub enum RuntimeHealthReport {
    /// Installation state is loaded.
    Known {
        /// Always `ok`.
        status: HealthStatus,
        /// Protocol major version (1).
        protocol: u32,
        /// Loaded installation generation.
        generation: u64,
        /// Runtime semver.
        runtime_version: String,
        /// Local or managed.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        mode: Option<RuntimeMode>,
        /// `Active` or `Expired`.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        state: Option<HealthState>,
        /// Lease end of the active snapshot (`utcSeconds`).
        #[serde(default, skip_serializing_if = "Option::is_none")]
        not_after: Option<String>,
    },
    /// Installation state is not loaded; guarded hooks fail closed.
    Unknown {
        /// Always `ok`.
        status: HealthStatus,
        /// Protocol major version (1).
        protocol: u32,
        /// Runtime semver.
        runtime_version: String,
        /// Local or managed.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        mode: Option<RuntimeMode>,
        /// Always `Unknown` when present.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        state: Option<HealthState>,
    },
}

impl WireDocument for RuntimeHealthReport {
    const DOCUMENT: Document = Document::RuntimeHealth;
}
