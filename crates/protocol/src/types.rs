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
    /// Managed mode: the active snapshot's lease ended (Phase 3).
    SnapshotExpired,
    /// Managed mode: no valid snapshot, e.g. a cold start (Phase 3).
    StateUnknown,
    /// The host-local kill switch denies everything, and the tenant has no installed feature a
    /// `kill_switch` denial reason could name (Phase 3).
    KillSwitch,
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
    /// Pages by page id (omitted on the wire when empty).
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub pages: BTreeMap<String, FeaturePage>,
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
    /// Page surfaces (omitted on the wire when empty).
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub page_surfaces: BTreeMap<String, String>,
}

/// One page of a feature.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct FeaturePage {
    /// Page surface (a key of the contract's `pageSurfaces` and of `requires.pageSurfaces`).
    pub surface: String,
    /// URL segment in the host's page namespace.
    pub slug: String,
    /// Page heading.
    pub title: String,
    /// Navigation entry, if the page appears in the host's navigation.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub navigation: Option<NavigationEntry>,
    /// Roles the page is meant for (narrows only; never grants).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub audience: Option<PageAudience>,
    /// The page's UI tree file.
    pub ui: FileRef,
}

/// How a page appears in the host's navigation.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct NavigationEntry {
    /// Link label.
    pub label: String,
    /// Ascending order (ties by feature id, then page id).
    pub order: u32,
}

/// Roles a page is meant for.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PageAudience {
    /// Host role names.
    pub roles: Vec<String>,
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

/// Declarative UI tree for one feature panel.
///
/// On the wire, `data` maps each data key to a resource call or a record read. This typed view
/// splits that map in two, like [`ResolvedPanel`] and [`SlotPanel`] do: [`UiTree::data`] holds
/// the resource calls and [`UiTree::records`] the record reads. Their keys must be disjoint;
/// serializing merges them back into one `data` map.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(from = "WireUiTree", into = "WireUiTree")]
pub struct UiTree {
    /// Protocol major version (1).
    pub protocol: u32,
    /// Resource calls by data key (the wire `data` entries with `resource`).
    pub data: BTreeMap<String, DataRequestTemplate>,
    /// Record reads by data key (the wire `data` entries with `record`).
    pub records: BTreeMap<String, RecordLocator>,
    /// Record queries by data key (the wire `data` entries with `query`; page trees only).
    pub queries: BTreeMap<String, QueryTemplate>,
    /// Root node.
    pub root: UiNode,
}

impl WireDocument for UiTree {
    const DOCUMENT: Document = Document::UiTree;
}

/// A form or a button of a UI tree: what a submit request can name.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TreeTrigger<'a> {
    /// A `form` node.
    Form {
        /// Form id.
        id: &'a str,
        /// What submitting it does.
        submit: &'a FormSubmit,
    },
    /// A `button` node.
    Button {
        /// Button id.
        id: &'a str,
        /// Host action name.
        action: &'a str,
        /// Action input.
        input: &'a BTreeMap<String, Expression>,
    },
}

impl TreeTrigger<'_> {
    /// The form or button id.
    #[must_use]
    pub const fn id(&self) -> &str {
        match self {
            Self::Form { id, .. } | Self::Button { id, .. } => id,
        }
    }

    /// The actions it triggers: a form's `thenAction` or action steps, a button's action.
    #[must_use]
    pub fn actions(&self) -> Vec<&str> {
        match self {
            Self::Form { submit, .. } => submit
                .then_action
                .iter()
                .map(|a| a.name.as_str())
                .chain(
                    submit
                        .steps
                        .iter()
                        .flatten()
                        .filter_map(crate::sequence::SubmitStep::action_name),
                )
                .collect(),
            Self::Button { action, .. } => vec![action],
        }
    }
}

impl UiTree {
    /// The tree's forms and buttons, in document order.
    #[must_use]
    pub fn triggers(&self) -> Vec<TreeTrigger<'_>> {
        fn walk<'a>(node: &'a UiNode, out: &mut Vec<TreeTrigger<'a>>) {
            match node {
                UiNode::Form { id, submit, .. } => out.push(TreeTrigger::Form { id, submit }),
                UiNode::Button {
                    id, action, input, ..
                } => out.push(TreeTrigger::Button { id, action, input }),
                UiNode::Stack { children, .. } => children.iter().for_each(|c| walk(c, out)),
                UiNode::When {
                    then, otherwise, ..
                } => {
                    walk(then, out);
                    if let Some(otherwise) = otherwise {
                        walk(otherwise, out);
                    }
                }
                UiNode::List { item, .. } => walk(item, out),
                UiNode::Text { .. }
                | UiNode::Badge { .. }
                | UiNode::Alert { .. }
                | UiNode::KeyValue { .. }
                | UiNode::Checkbox { .. }
                | UiNode::Input { .. }
                | UiNode::Select { .. }
                | UiNode::Link { .. } => {}
            }
        }
        let mut out = Vec::new();
        walk(&self.root, &mut out);
        out
    }
}

/// A [`UiTree`] exactly as on the wire: one `data` map of both kinds of source.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct WireUiTree {
    /// Protocol major version (1).
    pub protocol: u32,
    /// Data sources by data key.
    pub data: BTreeMap<String, DataSource>,
    /// Root node.
    pub root: UiNode,
}

impl From<WireUiTree> for UiTree {
    fn from(wire: WireUiTree) -> Self {
        let mut data = BTreeMap::new();
        let mut records = BTreeMap::new();
        let mut queries = BTreeMap::new();
        for (key, source) in wire.data {
            match source {
                DataSource::Resource(template) => {
                    data.insert(key, template);
                }
                DataSource::Record(RecordSource { record }) => {
                    records.insert(key, record);
                }
                DataSource::Query(QuerySource { query }) => {
                    queries.insert(key, query);
                }
            }
        }
        Self {
            protocol: wire.protocol,
            data,
            records,
            queries,
            root: wire.root,
        }
    }
}

impl From<UiTree> for WireUiTree {
    fn from(tree: UiTree) -> Self {
        let resources = tree
            .data
            .into_iter()
            .map(|(key, template)| (key, DataSource::Resource(template)));
        let records = tree
            .records
            .into_iter()
            .map(|(key, record)| (key, DataSource::Record(RecordSource { record })));
        let queries = tree
            .queries
            .into_iter()
            .map(|(key, query)| (key, DataSource::Query(QuerySource { query })));
        Self {
            protocol: tree.protocol,
            data: resources.chain(records).chain(queries).collect(),
            root: tree.root,
        }
    }
}

/// One data source of a UI tree.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(untagged)]
pub enum DataSource {
    /// `{"resource": …, "input": …}`.
    Resource(DataRequestTemplate),
    /// `{"record": {"collection": …, "id": …}}`.
    Record(RecordSource),
    /// `{"query": {"collection": …, "where": …, "limit": …}}`.
    Query(QuerySource),
}

/// Lists records of the feature's own storage (page trees only).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct QuerySource {
    /// The query.
    pub query: QueryTemplate,
}

/// A bounded equality query on a collection's indexed fields.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct QueryTemplate {
    /// Collection name.
    pub collection: String,
    /// Equality on indexed fields: literals or `slot.*` bindings (at most two).
    #[serde(default, rename = "where", skip_serializing_if = "Option::is_none")]
    pub filter: Option<BTreeMap<String, Expression>>,
    /// Most records (1-50); [`DEFAULT_QUERY_LIMIT`] when absent.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub limit: Option<u32>,
}

/// A query's `limit` when its tree sets none.
pub const DEFAULT_QUERY_LIMIT: u32 = 20;

impl QueryTemplate {
    /// The query's limit, or [`DEFAULT_QUERY_LIMIT`].
    #[must_use]
    pub fn effective_limit(&self) -> u32 {
        self.limit.unwrap_or(DEFAULT_QUERY_LIMIT)
    }
}

/// Reads one record of the feature's own storage.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RecordSource {
    /// Which record.
    pub record: RecordLocator,
}

/// One record of a declared collection.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RecordLocator {
    /// Collection name.
    pub collection: String,
    /// A literal record id or a `slot.*` binding (the schema allows nothing else here).
    pub id: Expression,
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
    /// Form whose fields are among its descendants.
    Form {
        /// Form id, unique among the tree's forms and buttons.
        id: String,
        /// What submitting does.
        submit: FormSubmit,
        /// Child nodes.
        children: Vec<UiNode>,
        /// Label of the submit control.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        submit_label: Option<String>,
    },
    /// Boolean form field.
    Checkbox {
        /// Field name.
        name: String,
        /// Field label.
        label: String,
        /// Initial value: `true`/`false` or a binding.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        value: Option<Expression>,
    },
    /// Text or number form field.
    Input {
        /// Field name.
        name: String,
        /// Field label.
        label: String,
        /// Text or number.
        input_type: InputType,
        /// Most code points (text only; 500 when absent).
        #[serde(default, skip_serializing_if = "Option::is_none")]
        max_length: Option<u32>,
        /// Smallest value (number only).
        #[serde(default, skip_serializing_if = "Option::is_none")]
        min: Option<Number>,
        /// Largest value (number only).
        #[serde(default, skip_serializing_if = "Option::is_none")]
        max: Option<Number>,
        /// Initial value: a literal of the input's type or a binding.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        value: Option<Expression>,
    },
    /// Choice of one option.
    Select {
        /// Field name.
        name: String,
        /// Field label.
        label: String,
        /// Options, values unique.
        options: Vec<SelectOption>,
        /// Initial value: an option value or a binding.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        value: Option<Expression>,
    },
    /// Repeats `item` for each element of an array.
    List {
        /// Binding to the array.
        items: Binding,
        /// Rendered per element; `item.*` reads the element.
        item: Box<UiNode>,
    },
    /// Host action trigger.
    Button {
        /// Button id, unique among the tree's forms and buttons.
        id: String,
        /// Button label.
        label: String,
        /// Host action name.
        action: String,
        /// Action input: literals or `data.*`/`slot.*` bindings.
        input: BTreeMap<String, Expression>,
        /// Confirmation question.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        confirm: Option<String>,
    },
    /// Link to another page of the same feature (page trees only).
    Link {
        /// Link text.
        label: String,
        /// Target page slug.
        page: String,
        /// Route context of the target: literals or bindings.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        context: Option<BTreeMap<String, Expression>>,
    },
}

/// What submitting a form does: write or create the record, then call the action.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct FormSubmit {
    /// Record to write; equal to one of the tree's record sources.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub save_record: Option<RecordLocator>,
    /// Record to create with a server-generated id (page trees only).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub create_record: Option<CreateRecord>,
    /// Host action to call afterwards.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub then_action: Option<ThenAction>,
    /// An ordered action sequence instead of the above (page trees only, ADR-0018).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub steps: Option<Vec<crate::sequence::SubmitStep>>,
}

/// A record a form creates: the form's values plus `set`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CreateRecord {
    /// Collection name.
    pub collection: String,
    /// Values not taken from the form: literals or `slot.*` bindings.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub set: Option<BTreeMap<String, Expression>>,
}

/// Host action called when a form is submitted.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ThenAction {
    /// Host action name.
    pub name: String,
    /// Action input: literals, `slot.*` bindings or `form.<field>` values.
    pub input: BTreeMap<String, Expression>,
}

/// Kind of an `input` node.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum InputType {
    /// Single-line text.
    Text,
    /// Number.
    Number,
}

/// One option of a `select` node.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SelectOption {
    /// Submitted value.
    pub value: String,
    /// Shown label.
    pub label: String,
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

/// One panel with what the host must resolve for it and what it may write or trigger.
///
/// On the wire, `data` maps each data key to a resource call or a record read. Like [`UiTree`],
/// this typed view splits that map in two: [`ResolvedPanel::data`] holds the resource calls and
/// [`ResolvedPanel::records`] the record reads; serializing merges them back. `collections`,
/// `forms` and `actions` are omitted on the wire when empty, so a panel without Phase 2
/// constructs has exactly the Phase 1 shape.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(from = "WireResolvedPanel", into = "WireResolvedPanel")]
pub struct ResolvedPanel {
    /// Feature ID.
    pub feature: String,
    /// Panel ID within the feature.
    pub panel_id: String,
    /// UI tree.
    pub tree: UiTree,
    /// Resource calls by data key (exactly the tree's resource sources).
    pub data: BTreeMap<String, DataRequest>,
    /// Record reads by data key (exactly the tree's record sources), ids substituted.
    pub records: BTreeMap<String, ResolvedRecord>,
    /// Queries by data key (exactly the tree's queries), values substituted.
    pub queries: BTreeMap<String, ResolvedQuery>,
    /// Declarations of the collections the tree's record sources, queries and creates name.
    pub collections: BTreeMap<String, CollectionDefinition>,
    /// What each of the tree's forms writes and triggers, by form id.
    pub forms: BTreeMap<String, ResolvedForm>,
    /// Every action the tree's forms and buttons may trigger, by name.
    pub actions: BTreeMap<String, ResolvedAction>,
}

/// A [`ResolvedPanel`] exactly as on the wire: one `data` map of both kinds of request.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct WireResolvedPanel {
    /// Feature ID.
    pub feature: String,
    /// Panel ID within the feature.
    pub panel_id: String,
    /// UI tree.
    pub tree: UiTree,
    /// Requests by data key.
    pub data: BTreeMap<String, PanelDataRequest>,
    /// Collection declarations (omitted when empty).
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub collections: BTreeMap<String, CollectionDefinition>,
    /// Forms (omitted when empty).
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub forms: BTreeMap<String, ResolvedForm>,
    /// Actions (omitted when empty).
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub actions: BTreeMap<String, ResolvedAction>,
}

impl From<WireResolvedPanel> for ResolvedPanel {
    fn from(wire: WireResolvedPanel) -> Self {
        let mut data = BTreeMap::new();
        let mut records = BTreeMap::new();
        let mut queries = BTreeMap::new();
        for (key, request) in wire.data {
            match request {
                PanelDataRequest::Resource(call) => {
                    data.insert(key, call);
                }
                PanelDataRequest::Record(RecordRequest { record }) => {
                    records.insert(key, record);
                }
                PanelDataRequest::Query(QueryRequest { query }) => {
                    queries.insert(key, query);
                }
            }
        }
        Self {
            feature: wire.feature,
            panel_id: wire.panel_id,
            tree: wire.tree,
            data,
            records,
            queries,
            collections: wire.collections,
            forms: wire.forms,
            actions: wire.actions,
        }
    }
}

impl From<ResolvedPanel> for WireResolvedPanel {
    fn from(panel: ResolvedPanel) -> Self {
        let resources = panel
            .data
            .into_iter()
            .map(|(key, call)| (key, PanelDataRequest::Resource(call)));
        let records = panel
            .records
            .into_iter()
            .map(|(key, record)| (key, PanelDataRequest::Record(RecordRequest { record })));
        let queries = panel
            .queries
            .into_iter()
            .map(|(key, query)| (key, PanelDataRequest::Query(QueryRequest { query })));
        Self {
            feature: panel.feature,
            panel_id: panel.panel_id,
            tree: panel.tree,
            data: resources.chain(records).chain(queries).collect(),
            collections: panel.collections,
            forms: panel.forms,
            actions: panel.actions,
        }
    }
}

/// One request of a resolved panel.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(untagged)]
pub enum PanelDataRequest {
    /// `{"resource": …, "input": …}`.
    Resource(DataRequest),
    /// `{"record": {"collection": …, "id": …}}`.
    Record(RecordRequest),
    /// `{"query": {"collection": …, "where": …, "limit": …}}`.
    Query(QueryRequest),
}

/// A query for the host SDK to run on the feature's storage.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct QueryRequest {
    /// The query.
    pub query: ResolvedQuery,
}

/// A query with its values substituted.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ResolvedQuery {
    /// Collection name.
    pub collection: String,
    /// Equality values by indexed field (strings, numbers or booleans).
    #[serde(rename = "where")]
    pub filter: BTreeMap<String, Value>,
    /// Most records.
    pub limit: u32,
}

/// A record a form creates, with its `set` values substituted.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ResolvedCreate {
    /// Collection name.
    pub collection: String,
    /// Values not taken from the form (strings, numbers or booleans).
    pub set: BTreeMap<String, Value>,
}

/// A record for the host SDK to read; a record that does not exist binds as `null`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RecordRequest {
    /// Which record.
    pub record: ResolvedRecord,
}

/// A record of a declared collection, with its id substituted from the slot context.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ResolvedRecord {
    /// Collection name.
    pub collection: String,
    /// Record id (`^[A-Za-z0-9_-]{1,64}$`).
    pub id: String,
}

/// What submitting one form writes and triggers.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ResolvedForm {
    /// The record the form writes.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub save_record: Option<ResolvedRecord>,
    /// The record the form creates.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub create_record: Option<ResolvedCreate>,
    /// The action called after the write (a key of the panel's `actions`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub then_action: Option<String>,
    /// The form's action sequence, step by step.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub steps: Option<Vec<crate::sequence::ResolvedStep>>,
}

/// An action a panel may trigger.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ResolvedAction {
    /// The contract's version of the action.
    pub version: String,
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
    /// Every data key of the tree: resource output, or a record (`feature-record` shape; `None`,
    /// serialized as `null`, when it does not exist).
    pub data: BTreeMap<String, Option<Map<String, Value>>>,
}

// ---------------------------------------------------------------------------
// Pages and navigation (runtime private API and same-origin route)
// ---------------------------------------------------------------------------

/// Navigation entries request (host SDK → runtime).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct NavigationRequest {
    /// Protocol major version (1).
    pub protocol: u32,
    /// Page surface name.
    pub surface: String,
    /// Page surface contract version.
    pub surface_version: String,
    /// Trusted context from the host's verified session.
    pub context: HostContext,
}

impl WireDocument for NavigationRequest {
    const DOCUMENT: Document = Document::NavigationRequest;
}

/// Navigation entries of one page surface for one tenant (runtime → host SDK).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct NavigationResolution {
    /// Pinned installation generation.
    pub generation: u64,
    /// W3C trace-id.
    pub trace_id: String,
    /// Entries, possibly none.
    pub entries: Vec<ResolvedNavigationEntry>,
}

impl WireDocument for NavigationResolution {
    const DOCUMENT: Document = Document::NavigationResolution;
}

/// One installed page with a navigation entry.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ResolvedNavigationEntry {
    /// Feature ID.
    pub feature: String,
    /// Page ID within the feature.
    pub page: String,
    /// URL segment.
    pub slug: String,
    /// Page heading.
    pub title: String,
    /// Label and order.
    pub navigation: NavigationEntry,
    /// Roles the page is meant for.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub audience: Option<PageAudience>,
}

/// Page resolution request (host SDK → runtime).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PageRequest {
    /// Protocol major version (1).
    pub protocol: u32,
    /// Page surface name.
    pub surface: String,
    /// Page surface contract version.
    pub surface_version: String,
    /// Page slug.
    pub slug: String,
    /// Trusted context from the host's verified session.
    pub context: HostContext,
    /// Route context hint; validate it against the surface's context schema.
    pub page_context: Map<String, Value>,
}

impl WireDocument for PageRequest {
    const DOCUMENT: Document = Document::PageRequest;
}

/// The page installed for one tenant under one slug (runtime → host SDK).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PageResolution {
    /// Pinned installation generation.
    pub generation: u64,
    /// W3C trace-id.
    pub trace_id: String,
    /// The page, or `None` (absent on the wire) when there is none to serve.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub page: Option<ResolvedPage>,
}

impl WireDocument for PageResolution {
    const DOCUMENT: Document = Document::PageResolution;
}

/// A resolved page: its metadata and its panel.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ResolvedPage {
    /// URL segment.
    pub slug: String,
    /// Page heading.
    pub title: String,
    /// Navigation entry, if any.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub navigation: Option<NavigationEntry>,
    /// Roles the page is meant for.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub audience: Option<PageAudience>,
    /// The page's panel (`panel_id` is the page id).
    pub panel: ResolvedPanel,
}

/// Same-origin page route response (host SDK → browser).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PageResponse {
    /// The page to render.
    pub page: PageView,
}

impl WireDocument for PageResponse {
    const DOCUMENT: Document = Document::PageResponse;
}

/// A page with resolved data.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PageView {
    /// URL segment.
    pub slug: String,
    /// Page heading.
    pub title: String,
    /// The panel with resolved data.
    pub panel: SlotPanel,
}

// ---------------------------------------------------------------------------
// Capability catalog and feature plans (authoring; compiler input)
// ---------------------------------------------------------------------------

/// Capability Catalog, version 1 (`capability-catalog`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CapabilityCatalog {
    /// Catalog format version (1).
    pub catalog_version: u32,
    /// Application ID.
    pub app_id: String,
    /// Environment name.
    pub environment: String,
    /// Digest of the contract the catalog was derived from.
    pub contract: String,
    /// Capabilities by `<kind>:<name>`.
    pub capabilities: BTreeMap<String, Capability>,
    /// Referenced contract schemas by key.
    pub schemas: BTreeMap<String, Map<String, Value>>,
    /// Renderer support.
    pub renderer: RendererSupport,
    /// Feature-owned storage support (version 2 only).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub storage: Option<StorageSupport>,
    /// Why capabilities are not (fully) authorable.
    pub diagnostics: Vec<CatalogDiagnostic>,
}

/// What a plan needs to know to define collections and views over them (catalog version 2).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct StorageSupport {
    /// View kinds the plan compiler supports.
    pub view_kinds: Vec<String>,
    /// Record field types a view can edit.
    pub field_types: Vec<String>,
    /// Bounds the plan compiler enforces.
    pub limits: BTreeMap<String, u64>,
    /// Per page surface: the record context field and the host's access classes.
    pub surfaces: BTreeMap<String, SurfaceStorage>,
}

/// Storage support of one page surface.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SurfaceStorage {
    /// Route-context field carrying a record id.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub record_context: Option<String>,
    /// Access classes by name.
    pub access_classes: BTreeMap<String, AccessClassSupport>,
}

/// One access class as the catalog describes it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct AccessClassSupport {
    /// What the class means.
    pub description: String,
    /// The anchor entity and the route-context field naming it.
    pub anchor: AccessAnchor,
    /// Operations the class allows.
    pub operations: Vec<RecordOperation>,
    /// Roles per operation.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub roles: Option<BTreeMap<RecordOperation, Vec<String>>>,
}

/// The host entity an access class anchors records to.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct AccessAnchor {
    /// Entity name.
    pub entity: String,
    /// Route-context field naming the entity.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub context: Option<String>,
}

impl WireDocument for CapabilityCatalog {
    const DOCUMENT: Document = Document::CapabilityCatalog;
}

/// One catalog capability.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Capability {
    /// `slot`, `pageSurface`, `navigation`, `resource`, `action`, `hook` or `component`.
    pub kind: String,
    /// Contract name.
    pub name: String,
    /// Declared semver.
    pub version: String,
    /// Contract description.
    pub description: String,
    /// Provider-supplied domain meaning.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub meaning: Option<String>,
    /// Whether a feature plan may use it.
    pub authorable: bool,
    /// Actions only: what it changes in the host (ADR-0018).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub effect: Option<crate::sequence::ActionEffect>,
    /// Permissions an installation needs to use it.
    pub permissions: Vec<String>,
    /// Schema keys by role (`context`, `input`, `output`, `props`).
    pub schemas: BTreeMap<String, String>,
    /// Known relationships.
    pub relationships: Vec<CapabilityRelationship>,
}

/// A known relationship of a capability.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CapabilityRelationship {
    /// `reads`, `triggers`, `opens` or `names`.
    #[serde(rename = "type")]
    pub relationship: String,
    /// Target capability id.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub target: Option<String>,
    /// JSON Pointer into this capability's schema instance.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub field: Option<String>,
    /// Entity the field names.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub entity: Option<String>,
    /// Plain-text explanation.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
}

/// UI tree support of the host renderer.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RendererSupport {
    /// UI tree protocol major.
    pub ui_tree: u32,
    /// Every node type.
    pub nodes: Vec<String>,
    /// Node types a page tree may use.
    pub page_nodes: Vec<String>,
}

/// Why a capability is not (fully) authorable.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CatalogDiagnostic {
    /// Stable code, e.g. `catalog.permissions_unknown`.
    pub code: String,
    /// `warning` or `info`.
    pub severity: String,
    /// Capability id.
    pub capability: String,
    /// What is wrong.
    pub message: String,
    /// How to fix it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub fix: Option<String>,
}

/// FeaturePlanV1 (`feature-plan`): compiler input, never a runtime trust grant.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct FeaturePlan {
    /// Plan format version (1).
    pub plan_version: u32,
    /// Feature identity.
    pub feature: PlanFeature,
    /// Catalog and contract digests the plan was written against.
    pub pins: PlanPins,
    /// Requested permissions.
    pub permissions: Vec<String>,
    /// The feature's own collections.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub collections: Option<BTreeMap<String, PlanCollection>>,
    /// Pages by page id.
    pub pages: BTreeMap<String, PlanPage>,
}

/// A feature-owned collection in a plan.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PlanCollection {
    /// Collection version (1 when absent).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub version: Option<u64>,
    /// Semantic description.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
    /// Access class on the page surface.
    pub access: String,
    /// Anchor field and entity.
    pub anchor: PlanAnchor,
    /// Record schema.
    pub record: RecordSchema,
    /// Indexed fields.
    pub indexes: Vec<String>,
    /// Largest canonical record body.
    pub max_record_bytes: u32,
    /// Most records per tenant.
    pub max_records_per_tenant: u32,
}

/// Which field anchors a record to which catalog entity.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PlanAnchor {
    /// Record field.
    pub field: String,
    /// Catalog entity.
    pub entity: String,
}

impl WireDocument for FeaturePlan {
    const DOCUMENT: Document = Document::FeaturePlan;
}

/// Feature identity in a plan.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PlanFeature {
    /// Feature ID.
    pub id: String,
    /// Feature semver.
    pub version: String,
    /// Semantic description.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
}

/// Catalog and contract pins of a plan.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PlanPins {
    /// Capability catalog digest.
    pub catalog: String,
    /// Contract digest.
    pub contract: String,
}

/// One planned page.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PlanPage {
    /// Page surface.
    pub surface: String,
    /// URL segment.
    pub slug: String,
    /// Page heading.
    pub title: String,
    /// Navigation entry.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub navigation: Option<NavigationEntry>,
    /// Audience.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub audience: Option<PageAudience>,
    /// What the page shows (exactly one of `view` and `views`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub view: Option<PlanView>,
    /// Several views, in order.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub views: Option<Vec<PlanView>>,
}

/// A page view: over a resource (`source`) or one of the plan's collections (`collection`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PlanView {
    /// Stable view id (required in `views`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub id: Option<String>,
    /// `list`, `detail`, `edit`, `create` or `action`.
    pub kind: String,
    /// Heading.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
    /// The resource call (resource views).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub source: Option<PlanSource>,
    /// The collection (collection views).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub collection: Option<String>,
    /// For resource `list`: the output field holding the array.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub items: Option<String>,
    /// Query equality bindings (collection `list`).
    #[serde(default, rename = "where", skip_serializing_if = "Option::is_none")]
    pub filter: Option<BTreeMap<String, PlanBinding>>,
    /// Most records (collection `list`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub limit: Option<u32>,
    /// Record id binding (collection `detail` and `edit`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub record: Option<PlanBinding>,
    /// Anchor binding (collection `create`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub anchor: Option<PlanBinding>,
    /// Fixed record values by field (collection `create`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub set: Option<BTreeMap<String, PlanConstant>>,
    /// Displayed fields or form controls.
    pub fields: Vec<PlanViewField>,
    /// Links to other pages of the plan.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub links: Option<Vec<PlanLink>>,
    /// Submit control label (`edit`, `create`, `action`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub submit_label: Option<String>,
    /// The sequence of an `action` view (ADR-0018).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub steps: Option<Vec<crate::sequence::PlanStep>>,
}

/// A displayed field or a form control.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(untagged)]
pub enum PlanViewField {
    /// A displayed value.
    Display(PlanDisplayField),
    /// A form control for a record field.
    Edit(PlanEditField),
    /// A form input of an `action` view's steps.
    Input(crate::sequence::PlanInputField),
}

/// A form control for a record field.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PlanEditField {
    /// Record field.
    pub field: String,
    /// Label.
    pub label: String,
    /// Labels of enum values.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub options: Option<BTreeMap<String, String>>,
}

/// A link to another page of the plan.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PlanLink {
    /// Link text.
    pub label: String,
    /// Target page id.
    pub page: String,
    /// Route context of the target.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub context: Option<BTreeMap<String, PlanBinding>>,
}

/// One resource call of a plan view.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PlanSource {
    /// Resource name.
    pub resource: String,
    /// Input bindings by input field.
    pub input: BTreeMap<String, PlanBinding>,
}

/// One displayed field.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PlanDisplayField {
    /// Label.
    pub label: String,
    /// Bound value.
    pub value: PlanBinding,
    /// `text` or `badge`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub display: Option<String>,
}

/// A plan binding: exactly one of `const`, `context` and `field`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub enum PlanBinding {
    /// A literal.
    Const(Value),
    /// A field of the page's route context.
    Context(String),
    /// A field of the source's output (or list element, or record body).
    Field(String),
    /// A system field of the shown record or row (`id`, `createdAt`, `updatedAt`).
    Record(String),
}

/// A fixed value of a plan: a literal.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PlanConstant {
    /// The literal.
    #[serde(rename = "const")]
    pub value: Value,
}

/// One stored record with its system fields.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct FeatureRecord {
    /// Record id.
    pub id: String,
    /// Optimistic version, from 1.
    pub version: u64,
    /// Creation time (RFC 3339, milliseconds, UTC).
    pub created_at: String,
    /// Last write time.
    pub updated_at: String,
    /// Actor id of the last write.
    pub updated_by: String,
    /// Record fields.
    pub body: Map<String, Value>,
}

impl WireDocument for FeatureRecord {
    const DOCUMENT: Document = Document::FeatureRecord;
}

// ---------------------------------------------------------------------------
// Submit route and actions
// ---------------------------------------------------------------------------

/// Body of the same-origin submit route (browser → host SDK).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(untagged)]
pub enum SubmitRequest {
    /// A form submit.
    Form(FormSubmission),
    /// A button press.
    Button(ButtonPress),
}

impl WireDocument for SubmitRequest {
    const DOCUMENT: Document = Document::SubmitRequest;
}

/// A form submit.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct FormSubmission {
    /// Slot name.
    pub slot: String,
    /// Slot context the panel was rendered with (a hint).
    pub slot_context: Map<String, Value>,
    /// Feature ID.
    pub feature: String,
    /// Panel ID within the feature.
    pub panel_id: String,
    /// Form id.
    pub form_id: String,
    /// Submitted values by field name: strings, numbers and booleans.
    pub values: BTreeMap<String, Value>,
    /// Version of the record the form showed; `Some(None)` (`null`) creates it. Absent when the
    /// form has no `saveRecord`.
    #[serde(default, skip_serializing_if = "Option::is_none", with = "nullable")]
    pub expected_version: Option<Option<u64>>,
    /// Per-attempt idempotency key.
    pub idempotency_key: String,
}

/// Body of the same-origin page submit route (browser → host SDK): a form of a feature page.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PageSubmitRequest {
    /// Page surface name.
    pub surface: String,
    /// Page slug.
    pub slug: String,
    /// Route context the page was rendered with (a hint).
    pub page_context: Map<String, Value>,
    /// Feature ID.
    pub feature: String,
    /// Page ID within the feature.
    pub page_id: String,
    /// Form id.
    pub form_id: String,
    /// Submitted values by field name: strings, numbers and booleans.
    pub values: BTreeMap<String, Value>,
    /// Version of the record the form showed; absent for a form that creates a record.
    #[serde(default, skip_serializing_if = "Option::is_none", with = "nullable")]
    pub expected_version: Option<Option<u64>>,
    /// Per-attempt idempotency key.
    pub idempotency_key: String,
}

impl WireDocument for PageSubmitRequest {
    const DOCUMENT: Document = Document::PageSubmitRequest;
}

/// A button press.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ButtonPress {
    /// Slot name.
    pub slot: String,
    /// Slot context the panel was rendered with (a hint).
    pub slot_context: Map<String, Value>,
    /// Feature ID.
    pub feature: String,
    /// Panel ID within the feature.
    pub panel_id: String,
    /// Button id.
    pub button_id: String,
    /// Per-attempt idempotency key.
    pub idempotency_key: String,
}

/// Distinguishes an absent member (`None`) from an explicit `null` (`Some(None)`).
mod nullable {
    use serde::{Deserialize, Deserializer, Serialize, Serializer};

    pub(super) fn serialize<T: Serialize, S: Serializer>(
        value: &Option<Option<T>>,
        serializer: S,
    ) -> Result<S::Ok, S::Error> {
        match value {
            Some(inner) => inner.serialize(serializer),
            None => serializer.serialize_none(),
        }
    }

    pub(super) fn deserialize<'de, T: Deserialize<'de>, D: Deserializer<'de>>(
        deserializer: D,
    ) -> Result<Option<Option<T>>, D::Error> {
        Option::<T>::deserialize(deserializer).map(Some)
    }
}

/// `200` body of the submit route.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SubmitResponse {
    /// The refreshed panel, or `None` (`null`) when it no longer renders.
    pub panel: Option<SlotPanel>,
    /// A form's action sequence: every step, all succeeded (ADR-0018).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub steps: Option<Vec<crate::sequence::StepOutcome>>,
}

impl WireDocument for SubmitResponse {
    const DOCUMENT: Document = Document::SubmitResponse;
}

/// Non-`200` body of the submit route (RFC 9457 problem details).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SubmitProblem {
    /// Problem type URI, usually `about:blank`.
    #[serde(rename = "type")]
    pub kind: String,
    /// Short summary.
    pub title: String,
    /// HTTP status.
    pub status: u16,
    /// Explanation for the user.
    pub detail: String,
    /// Stable code.
    pub code: String,
    /// W3C trace-id.
    pub trace_id: String,
    /// Correlation ID for support.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub diagnostic_id: Option<String>,
    /// The refreshed panel; `Some(None)` is an explicit `null`.
    #[serde(default, skip_serializing_if = "Option::is_none", with = "nullable")]
    pub panel: Option<Option<SlotPanel>>,
    /// With `version_conflict`: the stored record; `Some(None)` when it was deleted.
    #[serde(default, skip_serializing_if = "Option::is_none", with = "nullable")]
    pub current: Option<Option<CurrentRecord>>,
    /// With `invalid_values`: per-field errors.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub errors: Option<Vec<FieldError>>,
    /// With `action_blocked`: the guard denials.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reasons: Option<Vec<BlockReason>>,
    /// With `sequence_incomplete`: `partial` or `unresolved` (ADR-0018).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub outcome: Option<String>,
    /// With `sequence_incomplete`: each step's outcome.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub steps: Option<Vec<crate::sequence::StepOutcome>>,
}

impl WireDocument for SubmitProblem {
    const DOCUMENT: Document = Document::SubmitProblem;
}

/// A record as stored now.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CurrentRecord {
    /// Stored version.
    pub version: u64,
    /// Stored body.
    pub value: Map<String, Value>,
}

/// Why one submitted field was refused.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct FieldError {
    /// Field name.
    pub field: String,
    /// Plain-text message.
    pub message: String,
}

/// One guard denial in a submit problem.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct BlockReason {
    /// Feature whose guard denied.
    pub feature: String,
    /// Reason code.
    pub code: String,
    /// Plain-text message.
    pub message: String,
}

/// One host action invocation, as reported to the host's `onAudit` callback.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ActionAuditEvent {
    /// Application ID.
    pub app_id: String,
    /// Environment name.
    pub environment: String,
    /// External tenant ID.
    pub tenant_id: String,
    /// Acting user ID.
    pub actor_id: String,
    /// Action name.
    pub action: String,
    /// Action contract version.
    pub action_version: String,
    /// The panel control that invoked it; absent when host code called the action.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub trigger: Option<ActionTrigger>,
    /// Digest of the canonical input.
    pub input_digest: String,
    /// Idempotency key.
    pub idempotency_key: String,
    /// Outcome.
    pub outcome: ActionOutcome,
    /// Problem code of a refused or failed call.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub code: Option<String>,
    /// W3C trace-id.
    pub trace_id: String,
    /// When the call finished (RFC 3339, milliseconds, UTC).
    pub at: String,
    /// Milliseconds from receiving the call to its outcome.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub duration_ms: Option<u64>,
    /// Server log entry of a failure.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub diagnostic_id: Option<String>,
}

impl WireDocument for ActionAuditEvent {
    const DOCUMENT: Document = Document::ActionAuditEvent;
}

/// The panel control that invoked an action.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ActionTrigger {
    /// Feature ID.
    pub feature: String,
    /// Slot name.
    pub slot: String,
    /// Panel ID.
    pub panel_id: String,
    /// Form or button.
    pub kind: TriggerKind,
    /// Form or button id.
    pub id: String,
}

/// Kind of panel control.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum TriggerKind {
    /// A form submit.
    Form,
    /// A button press.
    Button,
}

/// One outcome of the submit route, as reported to the host's `onSubmitAudit` callback.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SubmitAuditEvent {
    /// Application ID.
    pub app_id: String,
    /// Environment name.
    pub environment: String,
    /// External tenant ID.
    pub tenant_id: String,
    /// Acting user ID.
    pub actor_id: String,
    /// Slot submitted to.
    pub slot: String,
    /// Feature of the panel, once found.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub feature: Option<String>,
    /// Panel id, once found.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub panel_id: Option<String>,
    /// Page slug, for a page form (then `slot` is the page surface).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub page: Option<String>,
    /// The form or button, once found.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub trigger: Option<SubmitTrigger>,
    /// The record the form saves.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub record: Option<AuditedRecord>,
    /// Idempotency key of the attempt.
    pub idempotency_key: String,
    /// Outcome.
    pub outcome: SubmitOutcome,
    /// Problem code of a refusal.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub code: Option<String>,
    /// W3C trace-id.
    pub trace_id: String,
    /// When the route answered (RFC 3339, milliseconds, UTC).
    pub at: String,
}

impl WireDocument for SubmitAuditEvent {
    const DOCUMENT: Document = Document::SubmitAuditEvent;
}

/// The form or button a submit named.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SubmitTrigger {
    /// `form` or `button`.
    pub kind: TriggerKind,
    /// Form or button id.
    pub id: String,
}

/// A record a submit wrote or would have written.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct AuditedRecord {
    /// Collection name.
    pub collection: String,
    /// Record id.
    pub id: String,
    /// Version written.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub version: Option<u64>,
}

/// Outcome of a submit.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SubmitOutcome {
    /// The record was written.
    Written,
    /// A transport retry of the same attempt found its write done.
    Replayed,
    /// The route refused the submit and wrote nothing.
    Refused,
}

/// Outcome of an action invocation.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ActionOutcome {
    /// `run` returned valid output.
    Succeeded,
    /// A stored result for the idempotency key was returned without running.
    Replayed,
    /// `authorize` refused.
    Denied,
    /// The input failed the action's input schema.
    InvalidInput,
    /// A guard blocked it.
    Blocked,
    /// `authorize` or `run` threw, timed out or returned invalid output.
    Failed,
}

// ---------------------------------------------------------------------------
// Runtime configuration and health
// ---------------------------------------------------------------------------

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

// ---------------------------------------------------------------------------
// Feature storage
// ---------------------------------------------------------------------------

/// Collections a feature stores records in (`feature-storage`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct FeatureStorage {
    /// Protocol major version (1).
    pub protocol: u32,
    /// Collections by name.
    pub collections: BTreeMap<String, CollectionDefinition>,
}

impl WireDocument for FeatureStorage {
    const DOCUMENT: Document = Document::FeatureStorage;
}

/// One feature storage collection.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CollectionDefinition {
    /// Collection schema version, starting at 1.
    pub version: u64,
    /// Semantic description.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
    /// Schema of a record body.
    pub record: RecordSchema,
    /// Indexed top-level scalar fields.
    pub indexes: Vec<String>,
    /// Largest canonical (RFC 8785) size of a record body in bytes.
    pub max_record_bytes: u32,
    /// Most records one tenant may create.
    pub max_records_per_tenant: u32,
    /// Page access class and anchor field (ADR-0016).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub access: Option<CollectionAccess>,
}

/// How pages reach a collection's records: the host's access class and the anchor field.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CollectionAccess {
    /// Access class name on the page surface.
    #[serde(rename = "class")]
    pub class_name: String,
    /// Required top-level string property linking a record to a host entity.
    pub anchor: String,
}

/// The `object` type name.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ObjectType {
    /// `"object"`.
    Object,
}

/// JSON Schema of a record body: a closed object.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RecordSchema {
    /// Dialect; the 2020-12 URI when present.
    #[serde(default, rename = "$schema", skip_serializing_if = "Option::is_none")]
    pub schema: Option<String>,
    /// Annotation.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
    /// Annotation.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
    /// Always `object`.
    #[serde(rename = "type")]
    pub kind: ObjectType,
    /// Always `false`.
    pub additional_properties: bool,
    /// Field schemas by name.
    pub properties: BTreeMap<String, FieldSchema>,
    /// Required fields.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub required: Option<Vec<String>>,
}

impl RecordSchema {
    /// Required field names (empty when `required` is absent).
    #[must_use]
    pub fn required_fields(&self) -> &[String] {
        self.required.as_deref().unwrap_or(&[])
    }
}

/// Schema of one record field, by type.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(
    tag = "type",
    rename_all = "camelCase",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
pub enum FieldSchema {
    /// A string.
    String {
        /// Annotation.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        title: Option<String>,
        /// Annotation.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        description: Option<String>,
        /// Allowed values.
        #[serde(default, rename = "enum", skip_serializing_if = "Option::is_none")]
        allowed: Option<Vec<String>>,
        /// The only allowed value.
        #[serde(default, rename = "const", skip_serializing_if = "Option::is_none")]
        constant: Option<String>,
        /// Fewest code points.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        min_length: Option<u32>,
        /// Most code points.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        max_length: Option<u32>,
        // No `pattern`: the record schema subset has no regular-expression keyword (WP-P2R
        // finding 1; `protocol/README.md`, Feature storage). `deny_unknown_fields` refuses one.
    },
    /// A number.
    Number {
        /// Annotation.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        title: Option<String>,
        /// Annotation.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        description: Option<String>,
        /// Allowed values.
        #[serde(default, rename = "enum", skip_serializing_if = "Option::is_none")]
        allowed: Option<Vec<Number>>,
        /// The only allowed value.
        #[serde(default, rename = "const", skip_serializing_if = "Option::is_none")]
        constant: Option<Number>,
        /// Inclusive lower bound.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        minimum: Option<Number>,
        /// Inclusive upper bound.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        maximum: Option<Number>,
        /// Exclusive lower bound.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        exclusive_minimum: Option<Number>,
        /// Exclusive upper bound.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        exclusive_maximum: Option<Number>,
        /// Values are multiples of this.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        multiple_of: Option<Number>,
    },
    /// An integer.
    Integer {
        /// Annotation.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        title: Option<String>,
        /// Annotation.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        description: Option<String>,
        /// Allowed values.
        #[serde(default, rename = "enum", skip_serializing_if = "Option::is_none")]
        allowed: Option<Vec<Number>>,
        /// The only allowed value.
        #[serde(default, rename = "const", skip_serializing_if = "Option::is_none")]
        constant: Option<Number>,
        /// Inclusive lower bound.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        minimum: Option<Number>,
        /// Inclusive upper bound.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        maximum: Option<Number>,
        /// Exclusive lower bound.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        exclusive_minimum: Option<Number>,
        /// Exclusive upper bound.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        exclusive_maximum: Option<Number>,
        /// Values are multiples of this.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        multiple_of: Option<Number>,
    },
    /// A boolean.
    Boolean {
        /// Annotation.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        title: Option<String>,
        /// Annotation.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        description: Option<String>,
        /// The only allowed value.
        #[serde(default, rename = "const", skip_serializing_if = "Option::is_none")]
        constant: Option<bool>,
    },
    /// An array of one item schema.
    Array {
        /// Annotation.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        title: Option<String>,
        /// Annotation.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        description: Option<String>,
        /// Schema of every item.
        items: Box<FieldSchema>,
        /// Fewest items.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        min_items: Option<u32>,
        /// Most items.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        max_items: Option<u32>,
        /// Items are distinct.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        unique_items: Option<bool>,
    },
    /// A nested closed object.
    Object {
        /// Annotation.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        title: Option<String>,
        /// Annotation.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        description: Option<String>,
        /// Always `false`.
        additional_properties: bool,
        /// Field schemas by name.
        properties: BTreeMap<String, FieldSchema>,
        /// Required fields.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        required: Option<Vec<String>>,
    },
}

impl FieldSchema {
    /// The JSON Schema type name: `string`, `number`, `integer`, `boolean`, `array` or `object`.
    #[must_use]
    pub const fn type_name(&self) -> &'static str {
        match self {
            Self::String { .. } => "string",
            Self::Number { .. } => "number",
            Self::Integer { .. } => "integer",
            Self::Boolean { .. } => "boolean",
            Self::Array { .. } => "array",
            Self::Object { .. } => "object",
        }
    }
}
