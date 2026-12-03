//! Guard sandbox (Phase 0 spike, WP-B): run pure TypeScript guards compiled to WASM.
//!
//! - **Engine:** Wasmtime, used directly. Extism was evaluated first; see `docs/phase0/sandbox.md`
//!   for why it is only kept behind the `extism-comparison` feature.
//! - **Guest ABI:** modules produced by `extism-js` (Extism JS PDK). The Extism kernel functions are
//!   implemented host-side in [`kernel`]; the WASI preview 1 surface is a deny-by-default shim in
//!   [`imports`]. Clock and randomness trap; there is no filesystem, network, env or stdin.
//! - **Isolation:** every evaluation gets a fresh `Store` and instance from a precompiled,
//!   verified module. No guest state survives a call.
//! - **Limits:** input size (pre-execution), wall clock (epoch interruption), instructions (fuel),
//!   linear memory (`ResourceLimiter`), kernel buffer and output size (kernel), guard count and
//!   total hook budget (here).

mod admission;
pub mod contract;
mod engine;
#[cfg(feature = "extism-comparison")]
pub mod extism_comparison;
pub mod imports;
mod kernel;
pub mod limits;
mod state;

use std::time::Instant;

pub use contract::{
    DenyReason, EnvelopeError, GuardEnvelope, GuardOutcome, GuardResult, ResultError, Unavailable,
    UnavailableKind, canonical_envelope, parse_envelope, parse_result,
};
pub use engine::{
    EngineConfig, GUARD_EXPORT, GuardModule, MAX_MODULE_BYTES, MAX_WASM_STACK_BYTES, RunFailure,
    RunStats, SandboxEngine, VerifyError, digest,
};
pub use limits::Limits;
pub use state::CancelToken;

/// Evaluates one guard against a serialized envelope.
///
/// The envelope is rejected before execution when it exceeds [`Limits::max_input_bytes`] or does
/// not match the envelope shape. The guest's output is validated strictly; anything outside the
/// contract is `invalid_output`. Never returns `Allowed` unless the guest produced a valid
/// `{"allowed": true}` result.
#[must_use]
pub fn evaluate_guard(module: &GuardModule, envelope_json: &[u8], limits: &Limits) -> GuardOutcome {
    evaluate_guard_with(module, envelope_json, limits, &CancelToken::new(), None).0
}

/// [`evaluate_guard`] with cancellation, an optional earlier deadline and run statistics.
pub fn evaluate_guard_with(
    module: &GuardModule,
    envelope_json: &[u8],
    limits: &Limits,
    cancel: &CancelToken,
    deadline: Option<Instant>,
) -> (GuardOutcome, RunStats) {
    let feature = module.feature();
    let input = match canonical_envelope(envelope_json, limits.max_input_bytes) {
        Ok(input) => input,
        Err(error) => {
            let kind = match error {
                EnvelopeError::TooLarge { .. } => UnavailableKind::InputTooLarge,
                EnvelopeError::Malformed(_) | EnvelopeError::UnsupportedProtocol(_) => {
                    UnavailableKind::InvalidInput
                }
            };
            let outcome = GuardOutcome::unavailable(kind, feature, error.to_string());
            return (outcome, RunStats::default());
        }
    };
    let own_deadline = Instant::now() + limits.timeout;
    let deadline = deadline.map_or(own_deadline, |d| d.min(own_deadline));
    let (result, stats) = module.run(&input, limits, deadline, cancel);
    let outcome = match result {
        Err(failure) => GuardOutcome::unavailable(failure.kind, feature, failure.detail),
        Ok(output) => match parse_result(&output, limits.max_output_bytes) {
            Err(error) => GuardOutcome::unavailable(
                UnavailableKind::InvalidOutput,
                feature,
                error.to_string(),
            ),
            Ok(result) if result.allowed => GuardOutcome::Allowed,
            Ok(result) => GuardOutcome::Denied {
                reasons: vec![DenyReason {
                    feature: feature.to_owned(),
                    reason_code: result.reason_code,
                    message: result.message,
                }],
            },
        },
    };
    (outcome, stats)
}

/// Evaluates every guard installed for a hook (spec §5.2).
///
/// - Guards run in stable feature-id order, regardless of the order given.
/// - More than [`Limits::max_guards`] guards is `limit_exceeded` (nothing runs).
/// - All guards share [`Limits::total_timeout`]; each also has its own [`Limits::timeout`].
/// - The first unavailable guard makes the hook unavailable and stops evaluation (fail closed;
///   runtime failures are never hidden behind a deny; precedence unavailable > denied > allowed).
///   Denials from guards evaluated before it are kept in the unavailable outcome's `reasons`. Otherwise any deny wins, with up to
///   [`Limits::max_reasons`] reasons. An empty guard list is allowed: the caller must only pass an
///   empty list when the installation state is known (spec §4.3).
#[must_use]
pub fn evaluate_hook(
    guards: &[GuardModule],
    envelope_json: &[u8],
    limits: &Limits,
    cancel: &CancelToken,
) -> GuardOutcome {
    if guards.len() > limits.max_guards {
        return GuardOutcome::call_unavailable(
            UnavailableKind::LimitExceeded,
            format!(
                "{} guards installed, limit is {}",
                guards.len(),
                limits.max_guards
            ),
        );
    }
    let mut ordered: Vec<&GuardModule> = guards.iter().collect();
    ordered.sort_by(|a, b| a.feature().cmp(b.feature()));
    let deadline = Instant::now() + limits.total_timeout;
    let mut reasons = Vec::new();
    for guard in ordered {
        match evaluate_guard_with(guard, envelope_json, limits, cancel, Some(deadline)).0 {
            GuardOutcome::Allowed => {}
            GuardOutcome::Denied { reasons: denied } => reasons.extend(denied),
            // The hook outcome is decided; skip the remaining guards.
            // Denials collected so far stay attached (WP-C: unavailable carries 0-32 reasons).
            GuardOutcome::Unavailable(mut unavailable) => {
                reasons.truncate(limits.max_reasons);
                unavailable.reasons = reasons;
                return GuardOutcome::Unavailable(unavailable);
            }
        }
    }
    if reasons.is_empty() {
        GuardOutcome::Allowed
    } else {
        reasons.truncate(limits.max_reasons);
        GuardOutcome::Denied { reasons }
    }
}
