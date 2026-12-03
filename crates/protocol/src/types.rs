//! Hand-written serde types for the protocol documents.
//!
//! The JSON Schemas in `protocol/schemas` are the source of truth and are always applied first
//! (see [`crate::decode`]); these types are the ergonomic view after validation. Names and string
//! patterns stay `String` because the schema already enforced them. Conformance tests decode every
//! valid fixture into these types and require the re-serialized canonical form to be
//! byte-identical, so a missing or misnamed field fails CI.

use std::collections::BTreeMap;

use serde::{Deserialize, Serialize};
use serde_json::{Map, Number, Value};

use crate::documents::Document;

/// A document type with a JSON Schema in the registry.
pub trait WireDocument: Serialize + serde::de::DeserializeOwned {
    /// Registry entry used to validate this type.
    const DOCUMENT: Document;
}

// ---------------------------------------------------------------------------
// Guards
// ---------------------------------------------------------------------------

/// Guard invocation envelope (host → runtime → guest).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct GuardEnvelope {
    /// Protocol major version (1).
    pub protocol: u32,
    /// Hook name, e.g. `job.beforeComplete`.
    pub hook: String,
    /// Hook contract version, e.g. `1.0.0`.
    pub hook_version: String,
    /// Trusted context from the host's verified session.
    pub context: HostContext,
    /// Hook-specific input; validate it against the hook's input schema.
    pub input: Map<String, Value>,
}

impl WireDocument for GuardEnvelope {
    const DOCUMENT: Document = Document::GuardEnvelope;
}

/// Trusted evaluation context built by the host server.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct HostContext {
    /// Application ID.
    pub app_id: String,
    /// Environment name.
    pub environment: String,
    /// External tenant ID.
    pub tenant_id: String,
    /// Acting user.
    pub actor: Actor,
    /// W3C trace-id.
    pub trace_id: String,
}

/// Acting user as resolved by the host.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Actor {
    /// User ID.
    pub id: String,
    /// Host roles.
    pub roles: Vec<String>,
}

/// Pure guard output (guest → runtime).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct GuardResult {
    /// Whether this guard allows the operation.
    pub allowed: bool,
    /// Machine-readable reason.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reason_code: Option<String>,
    /// Human-readable message.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub message: Option<String>,
}

impl WireDocument for GuardResult {
    const DOCUMENT: Document = Document::GuardResult;
}

/// Aggregated result of all enabled guards for one hook invocation (runtime → host SDK).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(
    tag = "outcome",
    rename_all = "snake_case",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
pub enum EvaluationOutcome {
    /// Every enabled guard allowed (or none is installed and the install state is known).
    Allowed {
        /// Always empty.
        reasons: Vec<DenialReason>,
        /// Pinned installation generation.
        generation: u64,
        /// W3C trace-id.
        trace_id: String,
    },
    /// At least one guard denied.
    Denied {
        /// Denials in stable feature-id order.
        reasons: Vec<DenialReason>,
        /// Pinned installation generation.
        generation: u64,
        /// W3C trace-id.
        trace_id: String,
    },
    /// A guard could not produce a valid result; blocks like a denial.
    Unavailable {
        /// What failed.
        unavailable: Unavailability,
        /// Denials collected before the failure.
        reasons: Vec<DenialReason>,
        /// Pinned installation generation.
        generation: u64,
        /// W3C trace-id.
        trace_id: String,
    },
}

impl WireDocument for EvaluationOutcome {
    const DOCUMENT: Document = Document::EvaluationOutcome;
}

/// One guard's denial.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct DenialReason {
    /// Feature whose guard denied.
    pub feature: String,
    /// Machine-readable reason.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reason_code: Option<String>,
    /// Human-readable message.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub message: Option<String>,
}

/// Why no valid guard result exists.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Unavailability {
    /// Failure kind.
    pub kind: UnavailableKind,
    /// Feature concerned, when the failure is feature-specific.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub feature: Option<String>,
}

/// Failure kind of an unavailable outcome.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum UnavailableKind {
    /// Deadline exceeded.
    Timeout,
    /// Guest trapped.
    Trap,
    /// Output did not validate as a guard result.
    InvalidOutput,
    /// Memory, fuel or output limit exceeded.
    LimitExceeded,
    /// Envelope exceeded the input limit.
    InputTooLarge,
    /// Required guard state (artifact, signature, installation) could not be verified.
    NotVerified,
    /// Envelope failed validation (limits aside). Fails closed instead of surfacing as a caller
    /// error at the guard layer.
    InvalidInput,
    /// Evaluation was cancelled by the host or the deadline owner before a result existed.
    Cancelled,
}

// ---------------------------------------------------------------------------
// Reference hook input: job.beforeComplete 1.0.0
// ---------------------------------------------------------------------------

/// Input snapshot for the reference app's `job.beforeComplete` 1.0.0 hook.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct JobBeforeCompleteInput {
    /// Job being completed.
    pub job: CompletionJob,
    /// Host-verified evidence.
    pub evidence: CompletionEvidence,
}

impl WireDocument for JobBeforeCompleteInput {
    const DOCUMENT: Document = Document::JobBeforeCompleteInputV1;
}

/// Job being completed.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CompletionJob {
    /// Job ID.
    pub id: String,
    /// Job kind.
    pub kind: JobKind,
    /// Value in integer cents.
    pub value_cents: u64,
    /// Host status, e.g. `in_progress`.
    pub status: String,
}

/// Job kind.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum JobKind {
    /// Commercial job.
    Commercial,
    /// Standard job.
    Standard,
}

/// Host-verified completion evidence.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CompletionEvidence {
    /// Verified photo references.
    pub verified_photo_refs: Vec<PhotoRef>,
    /// Whether the checklist is complete.
    pub checklist_complete: bool,
    /// Supervisor approval record; serialized as `null` when absent.
    pub supervisor_approval: Option<SupervisorApproval>,
}

/// Verified photo reference.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PhotoRef {
    /// Photo record ID.
    pub id: String,
}

/// Host-verified supervisor approval record.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SupervisorApproval {
    /// Whether the supervisor approved.
    pub approved: bool,
    /// Approving user ID.
    pub approver_id: String,
}

// ---------------------------------------------------------------------------
// Contract bundle
// ---------------------------------------------------------------------------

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
    /// Pure synchronous guard returning a [`GuardResult`].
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

// ---------------------------------------------------------------------------
// Feature manifest
// ---------------------------------------------------------------------------

/// Canonical feature bundle manifest.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct FeatureManifest {
    /// Protocol major version (1).
    pub protocol: u32,
    /// Feature ID.
    pub id: String,
    /// Feature semver.
    pub version: String,
    /// Semantic description.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
    /// Required host primitives.
    pub requires: FeatureRequirements,
    /// Requested permissions.
    pub permissions: Vec<String>,
    /// UI tree per slot.
    pub ui: BTreeMap<String, FileRef>,
    /// Guard module per hook.
    pub logic: BTreeMap<String, FileRef>,
    /// Storage collection schemas.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub storage: Option<FileRef>,
    /// Acceptance fixtures.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tests: Option<FileRef>,
}

impl WireDocument for FeatureManifest {
    const DOCUMENT: Document = Document::FeatureManifest;
}

/// Semver ranges per required primitive.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct FeatureRequirements {
    /// Slots.
    pub slots: BTreeMap<String, String>,
    /// Resources.
    pub resources: BTreeMap<String, String>,
    /// Actions.
    pub actions: BTreeMap<String, String>,
    /// Hooks.
    pub hooks: BTreeMap<String, String>,
    /// Components.
    pub components: BTreeMap<String, String>,
}

/// Digest-pinned file in a feature bundle.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct FileRef {
    /// Bundle-relative path.
    pub path: String,
    /// `sha256:` digest of the file.
    pub digest: String,
}

// ---------------------------------------------------------------------------
// UI tree
// ---------------------------------------------------------------------------

/// Declarative UI tree for one feature panel (Phase 1 minimal subset).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct UiTree {
    /// Protocol major version (1).
    pub protocol: u32,
    /// Resource calls by data key.
    pub data: BTreeMap<String, DataRequestTemplate>,
    /// Root node.
    pub root: UiNode,
}

impl WireDocument for UiTree {
    const DOCUMENT: Document = Document::UiTree;
}

/// One resource call declared by a UI tree.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct DataRequestTemplate {
    /// Resource name, e.g. `jobs.get`.
    pub resource: String,
    /// Input fields: literals or `slot.*` bindings (the schema allows nothing else here).
    pub input: BTreeMap<String, Expression>,
}

/// A literal or a binding.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(untagged)]
pub enum Expression {
    /// `{"bind": "data.job.status"}`.
    Bind(Binding),
    /// String, number, boolean or null.
    Literal(Literal),
}

/// Lookup of a `data.*` or `slot.*` path.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Binding {
    /// Dot-separated path.
    pub bind: String,
}

/// Literal value in a UI tree.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(untagged)]
pub enum Literal {
    /// `null`.
    Null,
    /// `true` or `false`.
    Bool(bool),
    /// Any finite number.
    Number(Number),
    /// Text under the `message` character rules.
    String(String),
}

/// Boolean test in a `when` node.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum Condition {
    /// Strict JSON equality.
    Eq([Expression; 2]),
    /// Strict JSON inequality.
    Ne([Expression; 2]),
    /// Left is a number greater than the bound.
    Gt(Expression, Number),
    /// Left is a number less than the bound.
    Lt(Expression, Number),
    /// Not null, false, 0 or the empty string.
    Truthy(Expression),
    /// Negation.
    Not(Box<Condition>),
    /// Every condition holds.
    All(Vec<Condition>),
    /// At least one condition holds.
    Any(Vec<Condition>),
}

/// One UI node.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(
    tag = "type",
    rename_all = "camelCase",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
pub enum UiNode {
    /// Vertical stack.
    Stack {
        /// Child nodes.
        children: Vec<UiNode>,
        /// Spacing between children.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        gap: Option<StackGap>,
    },
    /// Plain text.
    Text {
        /// Text value.
        value: Expression,
        /// Emphasis.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        tone: Option<TextTone>,
    },
    /// Short status label.
    Badge {
        /// Label value.
        value: Expression,
        /// Colour role.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        tone: Option<BadgeTone>,
    },
    /// Callout.
    Alert {
        /// Colour role.
        tone: AlertTone,
        /// Body text.
        body: String,
        /// Title text.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        title: Option<String>,
    },
    /// Labelled values.
    KeyValue {
        /// Rows.
        items: Vec<KeyValueItem>,
    },
    /// Conditional.
    When {
        /// Test.
        test: Condition,
        /// Rendered when the test holds.
        then: Box<UiNode>,
        /// Rendered otherwise.
        #[serde(default, rename = "else", skip_serializing_if = "Option::is_none")]
        otherwise: Option<Box<UiNode>>,
    },
}

/// One row of a `keyValue` node.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct KeyValueItem {
    /// Row label.
    pub label: String,
    /// Row value.
    pub value: Expression,
}

/// Spacing of a stack.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum StackGap {
    /// Small.
    Sm,
    /// Medium.
    Md,
    /// Large.
    Lg,
}

/// Emphasis of a text node.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum TextTone {
    /// Normal text.
    Default,
    /// De-emphasized.
    Muted,
    /// Emphasized.
    Strong,
}

/// Colour role of a badge.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum BadgeTone {
    /// Neutral.
    Neutral,
    /// Success.
    Success,
    /// Warning.
    Warning,
    /// Danger.
    Danger,
}

/// Colour role of an alert.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum AlertTone {
    /// Information.
    Info,
    /// Success.
    Success,
    /// Warning.
    Warning,
    /// Danger.
    Danger,
}

// ---------------------------------------------------------------------------
// Slots (runtime private API and same-origin route)
// ---------------------------------------------------------------------------

/// Slot resolution request (host SDK → runtime).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SlotRequest {
    /// Protocol major version (1).
    pub protocol: u32,
    /// Slot name, e.g. `job.details.sidebar`.
    pub slot: String,
    /// Slot contract version.
    pub slot_version: String,
    /// Trusted context from the host's verified session.
    pub context: HostContext,
    /// Slot context hint; validate it against the slot's context schema.
    pub slot_context: Map<String, Value>,
}

impl WireDocument for SlotRequest {
    const DOCUMENT: Document = Document::SlotRequest;
}

/// Panels installed for one slot and tenant (runtime → host SDK).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SlotResolution {
    /// Pinned installation generation.
    pub generation: u64,
    /// W3C trace-id.
    pub trace_id: String,
    /// Panels, possibly none.
    pub panels: Vec<ResolvedPanel>,
}

impl WireDocument for SlotResolution {
    const DOCUMENT: Document = Document::SlotResolution;
}

/// One panel with the resource calls the host must make for it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ResolvedPanel {
    /// Feature ID.
    pub feature: String,
    /// Panel ID within the feature.
    pub panel_id: String,
    /// UI tree.
    pub tree: UiTree,
    /// Resource calls by data key (exactly the tree's data keys).
    pub data: BTreeMap<String, DataRequest>,
}

/// Resource call with concrete input.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct DataRequest {
    /// Resource name.
    pub resource: String,
    /// Input; validate it against the resource's input schema.
    pub input: Map<String, Value>,
}

/// Same-origin slot route response (host SDK → browser).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SlotResponse {
    /// Panels to render, possibly none.
    pub panels: Vec<SlotPanel>,
}

impl WireDocument for SlotResponse {
    const DOCUMENT: Document = Document::SlotResponse;
}

/// One panel with resolved resource output.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SlotPanel {
    /// Feature ID.
    pub feature: String,
    /// Panel ID within the feature.
    pub panel_id: String,
    /// Correlation ID for logs and support.
    pub diagnostic_id: String,
    /// UI tree.
    pub tree: UiTree,
    /// Resource output by data key (exactly the tree's data keys).
    pub data: BTreeMap<String, Map<String, Value>>,
}

// ---------------------------------------------------------------------------
// Runtime configuration and health
// ---------------------------------------------------------------------------

/// Phase 1 local installation file (`adaptive.local.json`).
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
}

/// Unauthenticated runtime health response.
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
