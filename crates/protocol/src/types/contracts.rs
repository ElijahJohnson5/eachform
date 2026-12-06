//! Contract bundle.

use std::collections::BTreeMap;

use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};

use super::WireDocument;
use crate::documents::Document;

/// Host contract bundle for one application environment.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ContractBundle {
    /// Protocol major version (1).
    pub protocol_version: u32,
    /// Application ID.
    pub app_id: String,
    /// Environment name.
    pub environment: String,
    /// JSON Schemas by key.
    pub schemas: BTreeMap<String, Map<String, Value>>,
    /// Permission catalog.
    pub permissions: BTreeMap<String, PermissionDefinition>,
    /// Slots by name.
    pub slots: BTreeMap<String, SlotDefinition>,
    /// Read-only resources by name.
    pub resources: BTreeMap<String, OperationDefinition>,
    /// Host actions by name.
    pub actions: BTreeMap<String, OperationDefinition>,
    /// Hooks by name.
    pub hooks: BTreeMap<String, HookDefinition>,
    /// Component catalog by name.
    pub components: BTreeMap<String, ComponentDefinition>,
    /// Page surfaces by name (omitted on the wire when empty, so contracts without page surfaces
    /// keep their canonical form and digest).
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub page_surfaces: BTreeMap<String, PageSurfaceDefinition>,
}

impl WireDocument for ContractBundle {
    const DOCUMENT: Document = Document::ContractBundle;
}

/// Grantable permission scope.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PermissionDefinition {
    /// What the permission allows.
    pub description: String,
}

/// Named place in the host UI.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SlotDefinition {
    /// Declared semver.
    pub version: String,
    /// Semantic description.
    pub description: String,
    /// Schema key of the slot context.
    pub context: String,
    /// Permissions needed to render into the slot.
    pub permissions: Vec<String>,
    /// Present when the slot is a replaceable region (ADR-0031).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub region: Option<RegionDefinition>,
    /// Present when the slot is a host menu (ADR-0041).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub menu: Option<super::MenuDefinition>,
}

/// A replaceable region of a host screen (ADR-0031): which host blocks a layout may place.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RegionDefinition {
    /// How a feature may change it (`replace`, the only mode in v1).
    pub modes: Vec<String>,
    /// The host blocks (contract components), in the order of the host's default screen.
    pub blocks: Vec<String>,
}

/// A host-owned page namespace features place pages on.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PageSurfaceDefinition {
    /// Declared semver.
    pub version: String,
    /// Semantic description.
    pub description: String,
    /// Schema key of the page's route context.
    pub context: String,
    /// Permissions needed to place pages on the surface.
    pub permissions: Vec<String>,
}

/// Resource or action.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct OperationDefinition {
    /// Declared semver.
    pub version: String,
    /// Semantic description.
    pub description: String,
    /// Input schema key.
    pub input: String,
    /// Output schema key.
    pub output: String,
    /// Permissions needed to call it.
    pub permissions: Vec<String>,
}

/// Hook (v1: pure guard only).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct HookDefinition {
    /// Declared semver.
    pub version: String,
    /// Semantic description.
    pub description: String,
    /// Hook mode.
    pub mode: HookMode,
    /// Input schema key.
    pub input: String,
    /// Failure policy.
    pub failure_policy: FailurePolicy,
    /// Host-side deadline in milliseconds (1-100).
    pub deadline_ms: u32,
}

/// Hook mode.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum HookMode {
    /// Pure synchronous guard returning a [`GuardResult`](super::GuardResult).
    Guard,
}

/// What happens when a guard cannot produce a valid result.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum FailurePolicy {
    /// Fail closed.
    Deny,
}

/// UI component in the host catalog.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ComponentDefinition {
    /// Declared semver.
    pub version: String,
    /// Semantic description.
    pub description: String,
    /// Props schema key.
    pub props: String,
}
