//! Guard envelope, result and outcome shapes from `docs/plans/phase0-shared-contracts.md`.
//!
//! These are **local spike types**. Replace them with the generated `adaptive-protocol` types once
//! WP-C lands; the validation rules here (size limits, unknown fields, reason-code pattern) should
//! move with them so Rust and TypeScript reject the same payloads.

use serde::{Deserialize, Deserializer, Serialize};

/// Protocol major version accepted in the envelope.
pub const ENVELOPE_PROTOCOL: u32 = 1;
/// Maximum `message` length in Unicode scalar values.
pub const MAX_MESSAGE_CHARS: usize = 500;
/// Maximum `reasonCode` length in bytes (ASCII only).
pub const MAX_REASON_CODE_LEN: usize = 64;

/// Verified actor (host-resolved).
#[derive(Debug, Clone, PartialEq, Eq, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct GuardActor {
    /// Actor id.
    pub id: String,
    /// Actor roles.
    pub roles: Vec<String>,
}

/// Host-verified request context.
#[derive(Debug, Clone, PartialEq, Eq, Deserialize, Serialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct GuardContext {
    /// Application id.
    pub app_id: String,
    /// Environment name.
    pub environment: String,
    /// Tenant id from the host session.
    pub tenant_id: String,
    /// Actor from the host session.
    pub actor: GuardActor,
    /// Trace id echoed into the outcome.
    pub trace_id: String,
}

/// Guard invocation envelope. Unknown top-level (and context) fields are rejected.
#[derive(Debug, Clone, PartialEq, Deserialize, Serialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct GuardEnvelope {
    /// Protocol major version; must be [`ENVELOPE_PROTOCOL`].
    pub protocol: u32,
    /// Hook name, e.g. `job.beforeComplete`.
    pub hook: String,
    /// Hook contract version.
    pub hook_version: String,
    /// Host-verified context.
    pub context: GuardContext,
    /// Hook-specific input snapshot (validated against the hook schema by the host SDK).
    pub input: serde_json::Value,
}

/// Why an envelope was rejected before execution.
#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
pub enum EnvelopeError {
    /// Serialized envelope exceeds the input limit.
    #[error("envelope is {actual} bytes, limit is {limit}")]
    TooLarge {
        /// Actual size in bytes.
        actual: usize,
        /// Configured limit in bytes.
        limit: usize,
    },
    /// Not valid JSON or does not match the envelope shape.
    #[error("malformed envelope: {0}")]
    Malformed(String),
    /// Unsupported protocol version.
    #[error("unsupported envelope protocol {0}")]
    UnsupportedProtocol(u32),
}

/// Checks size first (before parsing), then shape.
pub fn parse_envelope(bytes: &[u8], max_bytes: usize) -> Result<GuardEnvelope, EnvelopeError> {
    if bytes.len() > max_bytes {
        return Err(EnvelopeError::TooLarge {
            actual: bytes.len(),
            limit: max_bytes,
        });
    }
    let envelope: GuardEnvelope =
        serde_json::from_slice(bytes).map_err(|e| EnvelopeError::Malformed(e.to_string()))?;
    if envelope.protocol != ENVELOPE_PROTOCOL {
        return Err(EnvelopeError::UnsupportedProtocol(envelope.protocol));
    }
    // WP-C schema: traceId is 32 lowercase hex characters.
    let trace = &envelope.context.trace_id;
    if trace.len() != 32
        || !trace
            .bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
    {
        return Err(EnvelopeError::Malformed(
            "traceId must be 32 lowercase hex characters".into(),
        ));
    }
    Ok(envelope)
}

/// Validates the envelope and returns the bytes the guest receives: the validated envelope
/// re-serialized, not the caller's bytes.
///
/// serde accepts some forms a JavaScript guest would read differently (a struct written as a JSON
/// array, duplicate keys inside `input`). Re-serializing means the guest sees exactly what the
/// host validated, so there is no parser differential between host and guest.
pub fn canonical_envelope(bytes: &[u8], max_bytes: usize) -> Result<Vec<u8>, EnvelopeError> {
    let envelope = parse_envelope(bytes, max_bytes)?;
    let canonical =
        serde_json::to_vec(&envelope).map_err(|e| EnvelopeError::Malformed(e.to_string()))?;
    if canonical.len() > max_bytes {
        return Err(EnvelopeError::TooLarge {
            actual: canonical.len(),
            limit: max_bytes,
        });
    }
    Ok(canonical)
}

/// A guard's validated result.
#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct GuardResult {
    /// Whether the guard allows the operation.
    pub allowed: bool,
    /// Optional machine-readable reason, `^[a-z0-9_.-]{1,64}$`.
    #[serde(default, deserialize_with = "present_string")]
    pub reason_code: Option<String>,
    /// Optional human-readable message, at most [`MAX_MESSAGE_CHARS`] characters.
    #[serde(default, deserialize_with = "present_string")]
    pub message: Option<String>,
}

/// Optional fields may be absent but not `null`.
fn present_string<'de, D: Deserializer<'de>>(deserializer: D) -> Result<Option<String>, D::Error> {
    String::deserialize(deserializer).map(Some)
}

/// Why a guest's output was rejected.
#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
pub enum ResultError {
    /// Serialized result exceeds the output limit.
    #[error("result is {actual} bytes, limit is {limit}")]
    TooLarge {
        /// Actual size in bytes.
        actual: usize,
        /// Configured limit in bytes.
        limit: usize,
    },
    /// Not JSON, wrong types, unknown or duplicate fields, or `null` optionals.
    #[error("malformed result: {0}")]
    Malformed(String),
    /// `reasonCode` does not match `^[a-z0-9_.-]{1,64}$`.
    #[error("invalid reasonCode")]
    BadReasonCode,
    /// `message` is longer than [`MAX_MESSAGE_CHARS`].
    #[error("message longer than {MAX_MESSAGE_CHARS} characters")]
    MessageTooLong,
}

/// `^[a-z0-9_.-]{1,64}$` without a regex dependency.
#[must_use]
pub fn is_valid_reason_code(code: &str) -> bool {
    (1..=MAX_REASON_CODE_LEN).contains(&code.len())
        && code.bytes().all(|b| {
            b.is_ascii_lowercase() || b.is_ascii_digit() || matches!(b, b'_' | b'.' | b'-')
        })
}

/// Strictly parses guest output. Anything outside the contract is invalid output.
pub fn parse_result(bytes: &[u8], max_bytes: usize) -> Result<GuardResult, ResultError> {
    if bytes.len() > max_bytes {
        return Err(ResultError::TooLarge {
            actual: bytes.len(),
            limit: max_bytes,
        });
    }
    // serde's derived struct visitor also accepts a JSON array (`[true]`); require an object.
    if bytes.iter().find(|b| !b.is_ascii_whitespace()) != Some(&b'{') {
        return Err(ResultError::Malformed(
            "result must be a JSON object".into(),
        ));
    }
    let result: GuardResult =
        serde_json::from_slice(bytes).map_err(|e| ResultError::Malformed(e.to_string()))?;
    if result
        .reason_code
        .as_deref()
        .is_some_and(|code| !is_valid_reason_code(code))
    {
        return Err(ResultError::BadReasonCode);
    }
    if result
        .message
        .as_deref()
        .is_some_and(|m| m.chars().count() > MAX_MESSAGE_CHARS)
    {
        return Err(ResultError::MessageTooLong);
    }
    Ok(result)
}

/// Why a guard could not produce a valid decision. The host treats every kind as deny on a
/// required guard; the runtime never maps it to allowed.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum UnavailableKind {
    /// Wall-clock deadline or instruction (fuel) budget exhausted.
    Timeout,
    /// Guest trapped, threw, exited or touched a denied capability.
    Trap,
    /// Output is not a valid guard result (shape, size, reason code, message).
    InvalidOutput,
    /// Memory, kernel-buffer or guard-count limit exceeded.
    LimitExceeded,
    /// Envelope larger than the input limit; rejected before execution.
    InputTooLarge,
    /// Module failed verification (forbidden import, bad exports, disabled wasm feature).
    NotVerified,
    /// **Deviation (spike):** envelope malformed or has unknown fields; not in the draft contract.
    InvalidInput,
    /// **Deviation (spike):** evaluation was cancelled by the caller; not in the draft contract.
    Cancelled,
}

/// One denying guard's reason.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DenyReason {
    /// Feature id of the denying guard.
    pub feature: String,
    /// Guard-provided reason code, if any.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reason_code: Option<String>,
    /// Guard-provided message, if any.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub message: Option<String>,
}

/// Details for an unavailable outcome.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct Unavailable {
    /// Failure class.
    pub kind: UnavailableKind,
    /// Feature id of the failing guard; `None` for call-level failures (e.g. too many guards).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub feature: Option<String>,
    /// Host-side diagnostic. Never sent to browsers; may contain guest-controlled text.
    #[serde(skip)]
    pub detail: String,
    /// Denials collected from earlier guards before the failure (emitted as top-level `reasons`).
    #[serde(skip)]
    pub reasons: Vec<DenyReason>,
}

/// Result of evaluating one guard or a whole hook.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum GuardOutcome {
    /// Every evaluated guard allowed.
    Allowed,
    /// At least one guard denied (deny wins). Reasons are in stable feature-id order.
    Denied {
        /// Bounded list of reasons.
        reasons: Vec<DenyReason>,
    },
    /// A guard could not produce a valid decision. Fail closed.
    Unavailable(Unavailable),
}

impl GuardOutcome {
    /// Shorthand for an unavailable outcome.
    #[must_use]
    pub fn unavailable(kind: UnavailableKind, feature: &str, detail: impl Into<String>) -> Self {
        Self::Unavailable(Unavailable {
            kind,
            feature: Some(feature.to_owned()),
            detail: detail.into(),
            reasons: Vec::new(),
        })
    }

    /// Unavailable outcome not attributable to a single feature.
    #[must_use]
    pub fn call_unavailable(kind: UnavailableKind, detail: impl Into<String>) -> Self {
        Self::Unavailable(Unavailable {
            kind,
            feature: None,
            detail: detail.into(),
            reasons: Vec::new(),
        })
    }

    /// `Some(kind)` when unavailable.
    #[must_use]
    pub fn unavailable_kind(&self) -> Option<UnavailableKind> {
        match self {
            Self::Unavailable(u) => Some(u.kind),
            _ => None,
        }
    }

    /// Wire form matching `protocol/schemas/evaluation-outcome.schema.json` (WP-C): `outcome`,
    /// `reasons` (always present), `unavailable` (when unavailable), `generation`, `traceId`.
    #[must_use]
    pub fn to_wire(&self, generation: u64, trace_id: &str) -> serde_json::Value {
        let mut wire = serde_json::Map::new();
        let (outcome, reasons): (&str, &[DenyReason]) = match self {
            Self::Allowed => ("allowed", &[]),
            Self::Denied { reasons } => ("denied", reasons),
            Self::Unavailable(u) => ("unavailable", &u.reasons),
        };
        wire.insert("outcome".into(), outcome.into());
        if let Self::Unavailable(u) = self {
            wire.insert(
                "unavailable".into(),
                serde_json::to_value(u).unwrap_or_default(),
            );
        }
        wire.insert(
            "reasons".into(),
            serde_json::to_value(reasons).unwrap_or_default(),
        );
        wire.insert("generation".into(), generation.into());
        wire.insert("traceId".into(), trace_id.into());
        serde_json::Value::Object(wire)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reason_code_pattern() {
        assert!(is_valid_reason_code("compliance.photos_missing"));
        assert!(is_valid_reason_code("a-b_c.9"));
        assert!(is_valid_reason_code(&"a".repeat(64)));
        assert!(!is_valid_reason_code(""));
        assert!(!is_valid_reason_code(&"a".repeat(65)));
        assert!(!is_valid_reason_code("Upper"));
        assert!(!is_valid_reason_code("has space"));
        assert!(!is_valid_reason_code("ünicode"));
    }

    #[test]
    fn result_rejects_null_duplicates_and_extra_fields() {
        let limit = 16 * 1024;
        assert!(parse_result(br#"{"allowed":true}"#, limit).is_ok());
        assert!(parse_result(br#"{"allowed":true,"reasonCode":null}"#, limit).is_err());
        assert!(parse_result(br#"{"allowed":true,"allowed":false}"#, limit).is_err());
        assert!(parse_result(br#"{"allowed":true,"extra":1}"#, limit).is_err());
        assert!(parse_result(br#"{"allowed":"yes"}"#, limit).is_err());
        assert!(parse_result(br#"{}"#, limit).is_err());
        assert!(parse_result(b"[true]", limit).is_err());
        let long = format!(r#"{{"allowed":false,"message":"{}"}}"#, "é".repeat(501));
        assert_eq!(
            parse_result(long.as_bytes(), limit),
            Err(ResultError::MessageTooLong)
        );
        let ok = format!(r#"{{"allowed":false,"message":"{}"}}"#, "é".repeat(500));
        assert!(parse_result(ok.as_bytes(), limit).is_ok());
    }

    #[test]
    fn wire_shape_matches_contract() {
        let denied = GuardOutcome::Denied {
            reasons: vec![DenyReason {
                feature: "installation-compliance".into(),
                reason_code: Some("compliance.photos_missing".into()),
                message: None,
            }],
        };
        assert_eq!(
            denied.to_wire(7, "t1"),
            serde_json::json!({
                "outcome": "denied",
                "reasons": [{"feature": "installation-compliance", "reasonCode": "compliance.photos_missing"}],
                "generation": 7,
                "traceId": "t1"
            })
        );
        let unavailable = GuardOutcome::unavailable(UnavailableKind::Timeout, "f", "secret detail");
        assert_eq!(
            unavailable.to_wire(1, "t"),
            serde_json::json!({
                "outcome": "unavailable",
                "unavailable": {"kind": "timeout", "feature": "f"},
                "reasons": [],
                "generation": 1,
                "traceId": "t"
            })
        );
        assert_eq!(
            GuardOutcome::Allowed.to_wire(0, "t"),
            serde_json::json!({"outcome": "allowed", "reasons": [], "generation": 0, "traceId": "t"})
        );
        let call = GuardOutcome::call_unavailable(UnavailableKind::LimitExceeded, "too many");
        assert_eq!(
            call.to_wire(2, "t")["unavailable"],
            serde_json::json!({"kind": "limit_exceeded"})
        );
    }
}
