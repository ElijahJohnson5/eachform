//! Guard sandbox (Phase 0 spike, WP-B): run pure TypeScript guards compiled to WASM.
//!
//! - **Engine:** Wasmtime, used directly. Extism was evaluated first; see `docs/phase0/sandbox.md`
//!   for why it is only kept behind the `extism-comparison` feature.
//! - **Guest ABI:** modules produced by `extism-js` (Extism JS PDK). The Extism kernel functions are
//!   implemented host-side in [`kernel`]; the WASI preview 1 surface is a deny-by-default shim in
//!   [`imports`]. Clock and randomness trap; there is no filesystem, network, env or stdin.
//! - **Isolation:** every evaluation gets a fresh `Store` and instance from a precompiled,
//!   verified module. No guest state survives a call.
//! - **Threads:** untrusted bytes are only ever processed on runtime-owned threads with a fixed
//!   native stack ([`WORKER_STACK_BYTES`]): envelopes are validated on a small process-wide host
//!   pool, guests run and their results are decoded on the engine's workers. The calling thread
//!   only waits, so every entry point is safe to call from any thread, whatever its stack size.
//! - **Limits:** input size (pre-execution), wall clock (epoch interruption), instructions (fuel),
//!   linear memory (`ResourceLimiter`), kernel buffer and output size (kernel), guard count and
//!   total hook budget (here).

mod admission;
mod cache;
mod compile;
pub mod contract;
mod engine;
#[cfg(feature = "extism-comparison")]
pub mod extism_comparison;
pub mod imports;
mod kernel;
pub mod limits;
pub mod precheck;
mod state;

use std::time::{Duration, Instant};

use std::sync::Arc;

use adaptive_protocol::HostContext;
use admission::{Tenant, host_pool};
use contract::canonical_envelope_with_context;
use engine::refused_failure;
use limits::deadline_after;

pub use adaptive_protocol::{DenialReason, EvaluationOutcome, Unavailability, UnavailableKind};
pub use admission::WORKER_STACK_BYTES;
pub use cache::{CacheLimits, CacheStats};
pub use compile::{
    BudgetExceeded, CompileBudget, PROBE_BINARY, PROBE_SUBCOMMAND, compile_probe_main,
};
pub use contract::{
    EnvelopeError, GuardOutcome, MAX_DETAIL_BYTES, ResultError, Unavailable, canonical_envelope,
    parse_envelope, parse_result, sanitize_detail,
};
pub use engine::{
    EPOCH_TICK_RANGE, EngineConfig, GUARD_EXPORT, GuardModule, MAX_CONCURRENT_RANGE,
    MAX_MODULE_BYTES, MAX_WASM_STACK_BYTES, RunFailure, RunStats, SandboxEngine, VerifyError,
    digest,
};
pub use limits::{Limits, LimitsError};
pub use precheck::{ShapeError, ShapeLimit, ShapeLimits};
pub use state::CancelToken;

/// Evaluates one guard against a serialized envelope.
///
/// The envelope goes through [`Limits::max_input_bytes`] and the protocol pipeline before
/// execution; a rejected envelope is a call-level `input_too_large` or `invalid_input` and the
/// guest never runs. The guest's output is decoded strictly as a protocol `guard-result`;
/// anything outside the contract is `invalid_output`. Never returns `Allowed` unless the guest
/// produced a valid `{"allowed": true}` result.
///
/// Blocks the calling thread (any thread; see the module docs) until the outcome is known. As
/// before H1b, the guard's [`Limits::timeout`] starts once the envelope is validated; validation
/// (including its queue time) has a budget of the same length.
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
    let validated = budget(limits, limits.timeout, deadline)
        .and_then(|by| guest_input(envelope_json, limits, by, cancel));
    let guard_deadline =
        validated.and_then(|input| Ok((input, budget(limits, limits.timeout, deadline)?)));
    match guard_deadline {
        Ok(((input, tenant), by)) => run_guard(module, &tenant, input, limits, cancel, by),
        Err(outcome) => (outcome, RunStats::default()),
    }
}

/// Checks the limits and returns `now + span`, capped at the caller's `deadline`.
/// Out-of-range limits are a call-level `limit_exceeded`: nothing runs.
fn budget(
    limits: &Limits,
    span: Duration,
    deadline: Option<Instant>,
) -> Result<Instant, GuardOutcome> {
    let invalid =
        |detail: String| GuardOutcome::call_unavailable(UnavailableKind::LimitExceeded, detail);
    limits
        .validate()
        .map_err(|error| invalid(format!("invalid limits: {error}")))?;
    let own = deadline_after(span).ok_or_else(|| invalid("deadline overflows the clock".into()))?;
    Ok(deadline.map_or(own, |d| d.min(own)))
}

/// Validates the envelope once, on the host pool, and returns the canonical bytes every guard
/// receives plus the tenant its guards are admitted as.
fn guest_input(
    envelope_json: &[u8],
    limits: &Limits,
    deadline: Instant,
    cancel: &CancelToken,
) -> Result<(Vec<u8>, Tenant), GuardOutcome> {
    let max_bytes = limits.max_input_bytes;
    // Also checked here so an oversized envelope is never copied.
    if envelope_json.len() > max_bytes {
        let error = EnvelopeError::TooLarge {
            actual: envelope_json.len(),
            limit: max_bytes,
        };
        return Err(GuardOutcome::call_unavailable(
            error.kind(),
            error.to_string(),
        ));
    }
    let bytes = envelope_json.to_vec();
    let validated = host_pool().execute(&None, deadline, cancel, move || {
        canonical_envelope_with_context(&bytes, max_bytes)
            .map(|(input, context)| (input, tenant_key(&context)))
            .map_err(|error| (error.kind(), error.to_string()))
    });
    match validated {
        Ok(Ok(input)) => Ok(input),
        Ok(Err((kind, detail))) => Err(GuardOutcome::call_unavailable(kind, detail)),
        Err(refused) => {
            let failure = refused_failure(refused, "envelope validation");
            Err(GuardOutcome::call_unavailable(failure.kind, failure.detail))
        }
    }
}

/// Admission key: tenant ids are only unique within an app, so the app is part of the key.
/// Neither id can contain a space (protocol `opaqueId`), so the joined key is unambiguous.
fn tenant_key(context: &HostContext) -> Tenant {
    Some(Arc::from(format!(
        "{} {}",
        context.app_id, context.tenant_id
    )))
}

/// Runs one guard on an already validated, canonical envelope, by `deadline`.
fn run_guard(
    module: &GuardModule,
    tenant: &Tenant,
    input: Vec<u8>,
    limits: &Limits,
    cancel: &CancelToken,
    deadline: Instant,
) -> (GuardOutcome, RunStats) {
    let feature = module.feature().to_owned();
    let max_output_bytes = limits.max_output_bytes;
    let decide = move |result| decide(&feature, result, max_output_bytes);
    let (outcome, stats) = module.run_then(tenant, input, limits, deadline, cancel, decide);
    let outcome = outcome.unwrap_or_else(|failure| {
        GuardOutcome::unavailable(failure.kind, module.feature(), failure.detail)
    });
    (outcome, stats)
}

/// Turns a raw guest result into the guard's decision. Runs on the guest worker.
fn decide(
    feature: &str,
    result: Result<Vec<u8>, RunFailure>,
    max_output_bytes: usize,
) -> GuardOutcome {
    match result {
        Err(failure) => GuardOutcome::unavailable(failure.kind, feature, failure.detail),
        Ok(output) => match parse_result(&output, max_output_bytes) {
            Err(error) => GuardOutcome::unavailable(
                UnavailableKind::InvalidOutput,
                feature,
                error.to_string(),
            ),
            Ok(result) if result.allowed => GuardOutcome::Allowed,
            Ok(result) => GuardOutcome::Denied {
                reasons: vec![DenialReason {
                    feature: feature.to_owned(),
                    reason_code: result.reason_code,
                    message: result.message,
                }],
            },
        },
    }
}

/// The order [`evaluate_hook`] runs guards in, and so the order of its deny reasons: feature id,
/// then module digest (`sha256:<hex>`, compared as a string). Total and independent of the input
/// order, so two guards that share a feature id are not ordered by accident of the caller.
#[must_use]
pub fn hook_order(a: &GuardModule, b: &GuardModule) -> std::cmp::Ordering {
    a.feature()
        .cmp(b.feature())
        .then_with(|| a.digest().cmp(b.digest()))
}

/// Evaluates every guard installed for a hook (spec §5.2).
///
/// - Limits outside their accepted ranges ([`Limits::validate`]) or more than
///   [`Limits::max_guards`] guards is a call-level `limit_exceeded` (nothing runs).
/// - The envelope is validated once, before any guard runs; a rejected envelope is a call-level
///   `input_too_large` or `invalid_input`, also when no guard is installed.
/// - Guards run in a total, stable order regardless of the order given: by feature id, then by
///   module digest ([`hook_order`]). Guards with the same feature id and digest are the same
///   deterministic code, so their relative order cannot change the outcome.
/// - All guards share [`Limits::total_timeout`], which starts once the envelope is validated
///   (validation has a budget of the same length); each guard also has its own [`Limits::timeout`].
/// - The first unavailable guard makes the hook unavailable and stops evaluation (fail closed;
///   runtime failures are never hidden behind a deny; precedence unavailable > denied > allowed).
///   Denials from guards evaluated before it are kept in the unavailable outcome's `reasons`.
///   Otherwise any deny wins, with up to [`Limits::max_reasons`] reasons. An empty guard list is
///   allowed: the caller must only pass an empty list when the installation state is known
///   (spec §4.3).
///
/// Safe to call from any thread (see the module docs).
#[must_use]
pub fn evaluate_hook(
    guards: &[GuardModule],
    envelope_json: &[u8],
    limits: &Limits,
    cancel: &CancelToken,
) -> GuardOutcome {
    let validation_deadline = match budget(limits, limits.total_timeout, None) {
        Ok(deadline) => deadline,
        Err(outcome) => return outcome,
    };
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
    let (input, tenant) = match guest_input(envelope_json, limits, validation_deadline, cancel) {
        Ok(input) => input,
        Err(outcome) => return outcome,
    };
    let deadline = match budget(limits, limits.total_timeout, None) {
        Ok(deadline) => deadline,
        Err(outcome) => return outcome,
    };
    let mut ordered: Vec<&GuardModule> = guards.iter().collect();
    ordered.sort_by(|a, b| hook_order(a, b));
    let mut reasons = Vec::new();
    for guard in ordered {
        let guard_deadline = match budget(limits, limits.timeout, Some(deadline)) {
            Ok(guard_deadline) => guard_deadline,
            Err(outcome) => return outcome,
        };
        let input = input.clone();
        match run_guard(guard, &tenant, input, limits, cancel, guard_deadline).0 {
            GuardOutcome::Allowed => {}
            GuardOutcome::Denied { reasons: denied } => reasons.extend(denied),
            // The hook outcome is decided; skip the remaining guards.
            // Denials collected so far stay attached (unavailable carries 0-32 reasons).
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
