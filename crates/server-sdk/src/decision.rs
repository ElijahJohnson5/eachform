//! Guard decisions: the runtime's verified outcome, the SDK's own `unavailable` when no valid
//! outcome exists, or an outage bypass the installation index proved safe. Only `allowed`
//! lets an operation proceed; everything else blocks it (fail closed).

use eachform_protocol::{DenialReason, EvaluationOutcome};
use serde::Serialize;
use serde_json::{Value, json};

use crate::guard_fleet::GuardReceipt;

/// Why the SDK has no valid decision from the runtime.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum SdkUnavailableKind {
    /// The deadline elapsed.
    Timeout,
    /// The caller cancelled.
    Cancelled,
    /// The runtime could not be reached.
    RuntimeUnreachable,
    /// The runtime answered with a non-200 status.
    RuntimeRejected,
    /// The answer was too large or not a valid `evaluation-outcome` for this request.
    InvalidResponse,
    /// The answer's MAC was missing or wrong.
    UnauthenticatedResponse,
    /// No runtime, or the hook is not registered.
    NotConfigured,
    /// The context or input failed validation (never sent).
    InvalidInput,
    /// The input exceeded the envelope limits (never sent).
    InputTooLarge,
    /// A bug.
    InternalError,
}

impl SdkUnavailableKind {
    /// The wire name, e.g. `runtime_unreachable`.
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Timeout => "timeout",
            Self::Cancelled => "cancelled",
            Self::RuntimeUnreachable => "runtime_unreachable",
            Self::RuntimeRejected => "runtime_rejected",
            Self::InvalidResponse => "invalid_response",
            Self::UnauthenticatedResponse => "unauthenticated_response",
            Self::NotConfigured => "not_configured",
            Self::InvalidInput => "invalid_input",
            Self::InputTooLarge => "input_too_large",
            Self::InternalError => "internal_error",
        }
    }
}

/// The runtime failure an outage bypass covered.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Outage {
    /// `runtime_unreachable`, `timeout`, `unauthenticated_response` or `runtime_rejected`.
    pub kind: &'static str,
    /// What failed.
    pub detail: String,
}

/// The result of [`crate::EachformServer::evaluate_guard`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum GuardDecision {
    /// The runtime's verified outcome (allowed, denied or its own unavailable).
    Runtime {
        /// The outcome.
        outcome: EvaluationOutcome,
        /// A guard fleet member's evidence of an allowed evaluation (ADR-0021), when it attested
        /// it.
        receipt: Option<GuardReceipt>,
    },
    /// No valid outcome from the runtime: blocks like a denial.
    Unavailable {
        /// Why.
        kind: SdkUnavailableKind,
        /// For logs; never show it to end users.
        detail: String,
        /// The evaluation's trace id.
        trace_id: String,
    },
    /// The runtime was down and the verified installation index proves the tenant has no guard
    /// on this hook (ADR-0026).
    OutageBypass {
        /// The index generation that proved it.
        generation: u64,
        /// The evaluation's trace id.
        trace_id: String,
        /// The outage.
        outage: Outage,
    },
}

impl GuardDecision {
    /// `true` only for an allowed outcome (from the runtime or a proved outage bypass).
    #[must_use]
    pub const fn is_allowed(&self) -> bool {
        matches!(
            self,
            Self::Runtime {
                outcome: EvaluationOutcome::Allowed { .. },
                ..
            } | Self::OutageBypass { .. }
        )
    }

    /// `allowed`, `denied` or `unavailable`.
    #[must_use]
    pub const fn outcome(&self) -> &'static str {
        match self {
            Self::Runtime {
                outcome: EvaluationOutcome::Allowed { .. },
                ..
            }
            | Self::OutageBypass { .. } => "allowed",
            Self::Runtime {
                outcome: EvaluationOutcome::Denied { .. },
                ..
            } => "denied",
            Self::Runtime {
                outcome: EvaluationOutcome::Unavailable { .. },
                ..
            }
            | Self::Unavailable { .. } => "unavailable",
        }
    }

    /// The denial reasons (empty unless denied, or collected before the runtime's own
    /// unavailability).
    #[must_use]
    pub fn reasons(&self) -> &[DenialReason] {
        match self {
            Self::Runtime {
                outcome:
                    EvaluationOutcome::Allowed { reasons, .. }
                    | EvaluationOutcome::Denied { reasons, .. }
                    | EvaluationOutcome::Unavailable { reasons, .. },
                ..
            } => reasons,
            _ => &[],
        }
    }

    /// The evaluation's trace id.
    #[must_use]
    pub fn trace_id(&self) -> &str {
        match self {
            Self::Runtime {
                outcome:
                    EvaluationOutcome::Allowed { trace_id, .. }
                    | EvaluationOutcome::Denied { trace_id, .. }
                    | EvaluationOutcome::Unavailable { trace_id, .. },
                ..
            }
            | Self::Unavailable { trace_id, .. }
            | Self::OutageBypass { trace_id, .. } => trace_id,
        }
    }

    /// The installation generation the decision was made under, if any.
    #[must_use]
    pub const fn generation(&self) -> Option<u64> {
        match self {
            Self::Runtime {
                outcome:
                    EvaluationOutcome::Allowed { generation, .. }
                    | EvaluationOutcome::Denied { generation, .. }
                    | EvaluationOutcome::Unavailable { generation, .. },
                ..
            }
            | Self::OutageBypass { generation, .. } => Some(*generation),
            Self::Unavailable { .. } => None,
        }
    }

    /// The decision as the TS SDK's JSON (`source` `runtime`, `sdk` or `installation-index`).
    #[must_use]
    pub fn to_json(&self) -> Value {
        match self {
            Self::Runtime { outcome, receipt } => {
                let mut value = serde_json::to_value(outcome).unwrap_or(Value::Null);
                value["allowed"] = json!(self.is_allowed());
                value["source"] = json!("runtime");
                if let Some(receipt) = receipt {
                    value["receipt"] = serde_json::to_value(receipt).unwrap_or(Value::Null);
                }
                value
            }
            Self::Unavailable {
                kind,
                detail,
                trace_id,
            } => json!({
                "allowed": false,
                "source": "sdk",
                "outcome": "unavailable",
                "unavailable": { "kind": kind.as_str() },
                "reasons": [],
                "generation": null,
                "traceId": trace_id,
                "detail": detail,
            }),
            Self::OutageBypass {
                generation,
                trace_id,
                outage,
            } => json!({
                "allowed": true,
                "source": "installation-index",
                "outcome": "allowed",
                "reasons": [],
                "generation": generation,
                "traceId": trace_id,
                "outage": { "kind": outage.kind, "detail": outage.detail },
            }),
        }
    }
}

impl Serialize for GuardDecision {
    fn serialize<S: serde::Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        self.to_json().serialize(serializer)
    }
}
