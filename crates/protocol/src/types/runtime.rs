//! Runtime configuration and health.

use std::collections::BTreeMap;

use serde::{Deserialize, Serialize};

use super::WireDocument;
use crate::documents::Document;

/// Phase 1 local installation file (`eachform.local.json`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct LocalInstallationConfig {
    /// Protocol major version (1).
    pub protocol: u32,
    /// Application ID.
    pub app_id: String,
    /// Environment name.
    pub environment: String,
    /// Installation generation.
    pub generation: u64,
    /// Contract bundle path, relative to the config file's directory.
    pub contract: String,
    /// Optional pin of the contract's canonical digest.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub contract_digest: Option<String>,
    /// Feature bundle directories by feature ID.
    pub features: BTreeMap<String, LocalFeatureSource>,
    /// Installations.
    pub installations: Vec<LocalInstallation>,
}

impl WireDocument for LocalInstallationConfig {
    const DOCUMENT: Document = Document::LocalInstallationConfig;
}

/// Where a feature bundle lives.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct LocalFeatureSource {
    /// Bundle directory, relative to the config file's directory.
    pub bundle: String,
    /// Optional pin of the bundle's `manifest.json` canonical digest.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub manifest_digest: Option<String>,
}

/// One feature installed for one tenant.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct LocalInstallation {
    /// External tenant ID.
    pub tenant_id: String,
    /// Feature ID (a key of `features`).
    pub feature: String,
    /// Granted permissions.
    pub grants: Vec<String>,
    /// Granted storage collections of the feature; absent means none.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub collections: Option<Vec<String>>,
    /// Record operations granted per collection for page access classes; absent means none.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub collection_operations: Option<BTreeMap<String, Vec<RecordOperation>>>,
}

/// An operation on feature records under an access class.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum RecordOperation {
    /// Read one record.
    Read,
    /// List records by a bounded query.
    List,
    /// Create a record (server-generated id).
    Create,
    /// Update a record (compare-and-set).
    Update,
    /// Move one declared field from an allowed state to a target state (compare-and-set).
    Transition,
}

impl RecordOperation {
    /// Wire name.
    #[must_use]
    pub const fn name(self) -> &'static str {
        match self {
            Self::Read => "read",
            Self::List => "list",
            Self::Create => "create",
            Self::Update => "update",
            Self::Transition => "transition",
        }
    }
}

impl LocalInstallation {
    /// Granted storage collections (empty when `collections` is absent).
    #[must_use]
    pub fn granted_collections(&self) -> &[String] {
        self.collections.as_deref().unwrap_or(&[])
    }

    /// Granted record operations of `collection` (empty when not granted).
    #[must_use]
    pub fn granted_operations(&self, collection: &str) -> &[RecordOperation] {
        self.collection_operations
            .as_ref()
            .and_then(|operations| operations.get(collection))
            .map_or(&[], Vec::as_slice)
    }
}

/// Unauthenticated runtime health response, Phase 1/2 shape (see
/// [`crate::RuntimeHealthReport`] for the Phase 3 members).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(
    tag = "installationState",
    rename_all = "snake_case",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
pub enum RuntimeHealth {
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
    },
    /// Installation state is not loaded; guarded hooks fail closed.
    Unknown {
        /// Always `ok`.
        status: HealthStatus,
        /// Protocol major version (1).
        protocol: u32,
        /// Runtime semver.
        runtime_version: String,
    },
}

impl WireDocument for RuntimeHealth {
    const DOCUMENT: Document = Document::RuntimeHealth;
}

/// Process status in a health response.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum HealthStatus {
    /// The process is serving requests.
    Ok,
}
