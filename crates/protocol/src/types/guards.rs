//! Guards: invocation envelope, guard result and aggregated evaluation outcome.

use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};

use super::WireDocument;
use crate::documents::Document;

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
