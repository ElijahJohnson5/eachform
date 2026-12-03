//! The guard contract at the sandbox boundary, on top of `adaptive-protocol`.
//!
//! Wire shapes and validation come from `adaptive_protocol` (one implementation, driven by the
//! JSON Schemas in `protocol/schemas` and shared with `@adaptive/protocol`). This module only adds
//! what is specific to the sandbox:
//!
//! - the runtime's configurable size limits, checked on the raw bytes before the protocol pipeline;
//! - the canonical (RFC 8785) re-serialization of the validated envelope that the guest receives;
//! - [`GuardOutcome`], the host-side decision, which carries diagnostics that never go on the
//!   wire and converts to the protocol's [`EvaluationOutcome`].

use adaptive_protocol::{
    DenialReason, EvaluationOutcome, GuardEnvelope, GuardResult, HostContext, ProtocolError, Stage,
    Unavailability, UnavailableKind, canonical_json, decode,
};

/// Why an envelope was rejected before execution.
#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
pub enum EnvelopeError {
    /// Raw or canonical envelope exceeds the runtime's input limit.
    #[error("envelope is {actual} bytes, limit is {limit}")]
    TooLarge {
        /// Actual size in bytes.
        actual: usize,
        /// Configured limit in bytes.
        limit: usize,
    },
    /// Rejected by the protocol pipeline (limits → parse → schema → semantic).
    #[error("invalid envelope: {0}")]
    Invalid(ProtocolError),
    /// The validated envelope could not be canonicalized (not expected for decoded values).
    #[error("envelope cannot be canonicalized: {0}")]
    Canonicalize(String),
}

impl EnvelopeError {
    /// Unavailable kind reported for this rejection. The protocol's `limits` stage (byte size or
    /// nesting depth) is `input_too_large`; every other rejection is `invalid_input`.
    #[must_use]
    pub fn kind(&self) -> UnavailableKind {
        match self {
            Self::TooLarge { .. } => UnavailableKind::InputTooLarge,
            Self::Invalid(error) if error.stage() == Stage::Limits => {
                UnavailableKind::InputTooLarge
            }
            Self::Invalid(_) | Self::Canonicalize(_) => UnavailableKind::InvalidInput,
        }
    }
}

/// Checks the runtime's size limit first (before parsing), then runs the protocol pipeline.
///
/// The protocol's own envelope limits (64 KiB, depth 32) always apply as well, so raising
/// `max_bytes` above them has no effect.
pub fn parse_envelope(bytes: &[u8], max_bytes: usize) -> Result<GuardEnvelope, EnvelopeError> {
    if bytes.len() > max_bytes {
        return Err(EnvelopeError::TooLarge {
            actual: bytes.len(),
            limit: max_bytes,
        });
    }
    decode::<GuardEnvelope>(bytes).map_err(EnvelopeError::Invalid)
}

/// Validates the envelope and returns the bytes the guest receives: the validated envelope in
/// RFC 8785 canonical form, not the caller's bytes.
///
/// The protocol parser accepts some inputs a JavaScript guest could read differently (duplicate
/// member names, last one wins; integral floats such as `5.0e5`, normalized to integers).
/// Re-serializing means the guest sees exactly what the host validated, so there is no parser
/// differential between host and guest, and the guest input's digest is the envelope's protocol
/// digest.
pub fn canonical_envelope(bytes: &[u8], max_bytes: usize) -> Result<Vec<u8>, EnvelopeError> {
    canonical_envelope_with_context(bytes, max_bytes).map(|(canonical, _)| canonical)
}

/// [`canonical_envelope`], plus the validated envelope's trusted context (for admission).
pub(crate) fn canonical_envelope_with_context(
    bytes: &[u8],
    max_bytes: usize,
) -> Result<(Vec<u8>, HostContext), EnvelopeError> {
    let envelope = parse_envelope(bytes, max_bytes)?;
    let canonical =
        canonical_json(&envelope).map_err(|e| EnvelopeError::Canonicalize(e.to_string()))?;
    // Canonical number formatting can grow the document (`1E9` becomes `1000000000`).
    if canonical.len() > max_bytes {
        return Err(EnvelopeError::TooLarge {
            actual: canonical.len(),
            limit: max_bytes,
        });
    }
    Ok((canonical, envelope.context))
}

/// Why a guest's output was rejected.
#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
pub enum ResultError {
    /// Serialized result exceeds the runtime's output limit.
    #[error("result is {actual} bytes, limit is {limit}")]
    TooLarge {
        /// Actual size in bytes.
        actual: usize,
        /// Configured limit in bytes.
        limit: usize,
    },
    /// Rejected by the protocol pipeline: not JSON, not an object, wrong types, unknown fields,
    /// `null` optionals, bad `reasonCode`, `message` over 500 code points, too deep.
    #[error("invalid result: {0}")]
    Invalid(ProtocolError),
}

/// Strictly parses guest output as a `guard-result`. Anything outside the contract is invalid
/// output.
pub fn parse_result(bytes: &[u8], max_bytes: usize) -> Result<GuardResult, ResultError> {
    if bytes.len() > max_bytes {
        return Err(ResultError::TooLarge {
            actual: bytes.len(),
            limit: max_bytes,
        });
    }
    decode::<GuardResult>(bytes).map_err(ResultError::Invalid)
}

/// Longest [`Unavailable::detail`] / [`RunFailure::detail`](super::RunFailure::detail), in bytes.
pub const MAX_DETAIL_BYTES: usize = 1024;
const TRUNCATED: &str = "…[truncated]";

/// Makes host-side diagnostic text safe to log or display (security review finding 13).
///
/// `detail` strings can carry guest-controlled text (error strings, output fragments quoted by
/// the result decoder). This keeps the result on one line and inert in terminals and log
/// viewers:
///
/// - C0 and C1 control characters and DEL (so newlines, `ESC` and therefore ANSI escape
///   sequences, NUL), bidirectional controls (U+061C, U+200E/F, U+202A–U+202E, U+2066–U+2069),
///   line/paragraph separators, zero-width and other invisible format characters (U+200B–U+200D,
///   U+2060–U+2064, U+FEFF, U+FFF9–U+FFFB) are replaced by a visible `\u{…}` escape;
/// - the result is cut to at most [`MAX_DETAIL_BYTES`] bytes on a character boundary, ending in
///   `…[truncated]` when cut.
///
/// Idempotent, so text sanitized at the run level can pass through it again unchanged.
#[must_use]
pub fn sanitize_detail(text: &str) -> String {
    let mut out = String::with_capacity(text.len().min(MAX_DETAIL_BYTES + 16));
    for c in text.chars() {
        if is_unsafe_in_logs(c) {
            out.push_str(&format!("\\u{{{:x}}}", u32::from(c)));
        } else {
            out.push(c);
        }
        if out.len() > MAX_DETAIL_BYTES {
            break;
        }
    }
    if out.len() > MAX_DETAIL_BYTES {
        let mut cut = MAX_DETAIL_BYTES - TRUNCATED.len();
        while !out.is_char_boundary(cut) {
            cut -= 1;
        }
        out.truncate(cut);
        out.push_str(TRUNCATED);
    }
    out
}

fn is_unsafe_in_logs(c: char) -> bool {
    c.is_control()
        || matches!(
            c,
            '\u{061c}'
                | '\u{200b}'..='\u{200f}'
                | '\u{2028}'..='\u{202e}'
                | '\u{2060}'..='\u{2064}'
                | '\u{2066}'..='\u{2069}'
                | '\u{feff}'
                | '\u{fff9}'..='\u{fffb}'
        )
}

/// Details for an unavailable outcome.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Unavailable {
    /// Wire part: failure kind and, for feature-specific failures, the feature.
    pub unavailability: Unavailability,
    /// Host-side diagnostic. Never sent to browsers; may quote guest-controlled text, so it is
    /// passed through [`sanitize_detail`] (one line, no control or bidi characters, bounded).
    pub detail: String,
    /// Denials collected from earlier guards before the failure (the outcome's `reasons`).
    pub reasons: Vec<DenialReason>,
}

/// Result of evaluating one guard or a whole hook (host-side view).
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum GuardOutcome {
    /// Every evaluated guard allowed.
    Allowed,
    /// At least one guard denied (deny wins). Reasons are in hook order (feature id, then module
    /// digest; see [`hook_order`](super::hook_order)).
    Denied {
        /// Bounded list of reasons.
        reasons: Vec<DenialReason>,
    },
    /// A guard could not produce a valid decision. Fail closed.
    Unavailable(Unavailable),
}

impl GuardOutcome {
    /// Unavailable outcome attributed to `feature`.
    #[must_use]
    pub fn unavailable(kind: UnavailableKind, feature: &str, detail: impl Into<String>) -> Self {
        Self::failed(kind, Some(feature.to_owned()), &detail.into())
    }

    /// Unavailable outcome not attributable to a single feature (e.g. too many guards, invalid
    /// envelope).
    #[must_use]
    pub fn call_unavailable(kind: UnavailableKind, detail: impl Into<String>) -> Self {
        Self::failed(kind, None, &detail.into())
    }

    fn failed(kind: UnavailableKind, feature: Option<String>, detail: &str) -> Self {
        Self::Unavailable(Unavailable {
            unavailability: Unavailability { kind, feature },
            detail: sanitize_detail(detail),
            reasons: Vec::new(),
        })
    }

    /// `Some(kind)` when unavailable.
    #[must_use]
    pub fn unavailable_kind(&self) -> Option<UnavailableKind> {
        match self {
            Self::Unavailable(u) => Some(u.unavailability.kind),
            _ => None,
        }
    }

    /// The protocol `evaluation-outcome` for this decision. Diagnostics (`detail`) are dropped.
    #[must_use]
    pub fn to_evaluation_outcome(
        &self,
        generation: u64,
        trace_id: impl Into<String>,
    ) -> EvaluationOutcome {
        let trace_id = trace_id.into();
        match self {
            Self::Allowed => EvaluationOutcome::Allowed {
                reasons: Vec::new(),
                generation,
                trace_id,
            },
            Self::Denied { reasons } => EvaluationOutcome::Denied {
                reasons: reasons.clone(),
                generation,
                trace_id,
            },
            Self::Unavailable(u) => EvaluationOutcome::Unavailable {
                unavailable: u.unavailability.clone(),
                reasons: u.reasons.clone(),
                generation,
                trace_id,
            },
        }
    }
}

#[cfg(test)]
mod tests {
    use adaptive_protocol::{Document, validate_value};
    use serde_json::json;

    use super::*;

    const TRACE: &str = "4bf92f3577b34da6a3ce929d0e0e4736";

    fn stage_of(result: Result<GuardResult, ResultError>) -> Option<Stage> {
        match result {
            Err(ResultError::Invalid(error)) => Some(error.stage()),
            _ => None,
        }
    }

    #[test]
    fn result_parsing_is_the_protocol_pipeline() {
        let limit = 16 * 1024;
        assert!(parse_result(br#"{"allowed":true}"#, limit).is_ok());
        for bytes in [
            br#"{"allowed":true,"reasonCode":null}"#.as_slice(),
            br#"{"allowed":true,"extra":1}"#,
            br#"{"allowed":"yes"}"#,
            br#"{}"#,
            b"[true]",
            br#"{"allowed":false,"reasonCode":"Upper"}"#,
        ] {
            assert_eq!(
                stage_of(parse_result(bytes, limit)),
                Some(Stage::Schema),
                "{}",
                String::from_utf8_lossy(bytes)
            );
        }
        assert_eq!(
            stage_of(parse_result(b"not json", limit)),
            Some(Stage::Parse)
        );
        assert_eq!(
            stage_of(parse_result(br#"{"allowed":true,"m":[[[[]]]]}"#, limit)),
            Some(Stage::Limits)
        );
        let long = format!(r#"{{"allowed":false,"message":"{}"}}"#, "é".repeat(501));
        assert_eq!(
            stage_of(parse_result(long.as_bytes(), limit)),
            Some(Stage::Schema)
        );
        let ok = format!(r#"{{"allowed":false,"message":"{}"}}"#, "é".repeat(500));
        assert!(parse_result(ok.as_bytes(), limit).is_ok());
        assert!(matches!(
            parse_result(br#"{"allowed":true}"#, 4),
            Err(ResultError::TooLarge {
                actual: 16,
                limit: 4
            })
        ));
    }

    #[test]
    fn envelope_errors_map_to_unavailable_kinds() {
        let too_deep = format!(
            r#"{{"protocol":1,"input":{{"a":{}{}}}}}"#,
            "[".repeat(40),
            "]".repeat(40)
        );
        let cases: [(&[u8], usize, UnavailableKind); 4] = [
            (b"{}", 1, UnavailableKind::InputTooLarge),
            (
                too_deep.as_bytes(),
                64 * 1024,
                UnavailableKind::InputTooLarge,
            ),
            (b"not json", 64 * 1024, UnavailableKind::InvalidInput),
            (
                br#"{"protocol":1}"#,
                64 * 1024,
                UnavailableKind::InvalidInput,
            ),
        ];
        for (bytes, limit, kind) in cases {
            let error = canonical_envelope(bytes, limit).unwrap_err();
            assert_eq!(error.kind(), kind, "{error}");
        }
    }

    #[test]
    fn guest_receives_the_rfc8785_form_of_the_validated_envelope() {
        // Members out of order, whitespace, an integral float and a duplicate (last wins).
        let raw = format!(
            r#"{{ "input": {{"v": 5.0e5, "w": 1, "w": 2}}, "protocol": 1, "hook": "job.beforeComplete",
                "hookVersion": "1.0.0", "context": {{"traceId": "{TRACE}", "appId": "app",
                "environment": "development", "tenantId": "t", "actor": {{"id": "u", "roles": []}}}} }}"#
        );
        let canonical = canonical_envelope(raw.as_bytes(), 64 * 1024).unwrap();
        assert_eq!(
            String::from_utf8(canonical).unwrap(),
            format!(
                r#"{{"context":{{"actor":{{"id":"u","roles":[]}},"appId":"app","environment":"development","tenantId":"t","traceId":"{TRACE}"}},"hook":"job.beforeComplete","hookVersion":"1.0.0","input":{{"v":500000,"w":2}},"protocol":1}}"#
            )
        );
    }

    #[test]
    fn evaluation_outcomes_validate_against_the_protocol_schema() {
        let reason = DenialReason {
            feature: "installation-compliance".into(),
            reason_code: Some("compliance.photos_missing".into()),
            message: None,
        };
        let denied = GuardOutcome::Denied {
            reasons: vec![reason.clone()],
        };
        let mut after_denial = GuardOutcome::unavailable(UnavailableKind::Cancelled, "z", "secret");
        if let GuardOutcome::Unavailable(u) = &mut after_denial {
            u.reasons = vec![reason];
        }
        let cases = [
            (
                GuardOutcome::Allowed,
                json!({"outcome": "allowed", "reasons": [], "generation": 0, "traceId": TRACE}),
            ),
            (
                denied,
                json!({
                    "outcome": "denied",
                    "reasons": [{"feature": "installation-compliance", "reasonCode": "compliance.photos_missing"}],
                    "generation": 7,
                    "traceId": TRACE
                }),
            ),
            (
                GuardOutcome::unavailable(UnavailableKind::Timeout, "f", "secret detail"),
                json!({
                    "outcome": "unavailable",
                    "unavailable": {"kind": "timeout", "feature": "f"},
                    "reasons": [],
                    "generation": 1,
                    "traceId": TRACE
                }),
            ),
            (
                GuardOutcome::call_unavailable(UnavailableKind::InvalidInput, "bad envelope"),
                json!({
                    "outcome": "unavailable",
                    "unavailable": {"kind": "invalid_input"},
                    "reasons": [],
                    "generation": 2,
                    "traceId": TRACE
                }),
            ),
            (
                after_denial,
                json!({
                    "outcome": "unavailable",
                    "unavailable": {"kind": "cancelled", "feature": "z"},
                    "reasons": [{"feature": "installation-compliance", "reasonCode": "compliance.photos_missing"}],
                    "generation": 3,
                    "traceId": TRACE
                }),
            ),
        ];
        for (outcome, expected) in cases {
            let generation = expected["generation"].as_u64().unwrap();
            let wire =
                serde_json::to_value(outcome.to_evaluation_outcome(generation, TRACE)).unwrap();
            assert_eq!(wire, expected);
            validate_value(Document::EvaluationOutcome, &wire).unwrap();
        }
    }

    #[test]
    fn details_are_one_inert_bounded_line() {
        let hostile = "ok\n\r\t\0\u{1b}[31mred\u{1b}[0m\u{7f}\u{85}\u{9b}2J\u{202e}txt\u{2066}\u{200b}\u{feff}\u{2028}";
        let clean = sanitize_detail(hostile);
        assert_eq!(
            clean,
            r"ok\u{a}\u{d}\u{9}\u{0}\u{1b}[31mred\u{1b}[0m\u{7f}\u{85}\u{9b}2J\u{202e}txt\u{2066}\u{200b}\u{feff}\u{2028}"
        );
        assert!(!clean.chars().any(is_unsafe_in_logs));
        assert_eq!(sanitize_detail(&clean), clean, "idempotent");
        // Ordinary text, including non-ASCII, is untouched.
        assert_eq!(
            sanitize_detail("guest error (rc 1): é ✓"),
            "guest error (rc 1): é ✓"
        );

        for long in ["é".repeat(4000), "\u{1b}".repeat(4000), "a".repeat(1025)] {
            let cut = sanitize_detail(&long);
            assert!(cut.len() <= MAX_DETAIL_BYTES, "{}", cut.len());
            assert!(cut.ends_with(TRUNCATED));
            assert_eq!(sanitize_detail(&cut), cut, "idempotent");
        }
        assert_eq!(sanitize_detail(&"a".repeat(1024)).len(), 1024);

        let GuardOutcome::Unavailable(u) =
            GuardOutcome::unavailable(UnavailableKind::Trap, "f", "a\nb")
        else {
            unreachable!()
        };
        assert_eq!(u.detail, r"a\u{a}b");
    }
}
