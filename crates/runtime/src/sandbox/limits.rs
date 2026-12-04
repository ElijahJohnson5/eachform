//! Per-evaluation budgets (spec §5.3).
//!
//! `Limits` is plain data so callers can build it with struct-update syntax; every evaluation entry
//! point calls [`Limits::validate`] first and turns an out-of-range value into a call-level
//! `limit_exceeded` outcome instead of panicking or running with a meaningless budget.

use std::fmt;
use std::ops::RangeInclusive;
use std::time::{Duration, Instant};

use eachform_protocol::Document;

/// Budgets applied to every guard evaluation. Defaults follow spec §5.3.
///
/// Every field must lie in the range of its `*_RANGE` constant; see [`Limits::validate`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Limits {
    /// Maximum serialized envelope size. Checked before any guest code runs. The protocol's
    /// `guard-envelope` limits (64 KiB, depth 32) apply on top, so a larger value has no effect.
    pub max_input_bytes: usize,
    /// Maximum serialized result size. Enforced by the kernel at `output_set` and again on parse.
    /// The protocol's `guard-result` limits (16 KiB, depth 4) apply on top.
    pub max_output_bytes: usize,
    /// Maximum guest linear memory (initial + growth), enforced by a `ResourceLimiter`.
    pub max_memory_bytes: usize,
    /// Maximum host-side kernel buffer (guest `alloc` calls: output, error text, temporaries).
    pub max_kernel_bytes: usize,
    /// Wall-clock deadline per guard, enforced by epoch interruption (instantiation included).
    pub timeout: Duration,
    /// Deterministic instruction budget per guard (Wasmtime fuel). `None` disables it for this
    /// call (the wall clock still applies); the engine must have been built with fuel enabled
    /// for `Some` to apply. `Some(0)` is rejected.
    pub fuel: Option<u64>,
    /// Maximum guards evaluated for one hook call; more is `limit_exceeded`.
    pub max_guards: usize,
    /// Total wall-clock budget for all guards of one hook call.
    pub total_timeout: Duration,
    /// Maximum deny reasons returned for one hook call.
    pub max_reasons: usize,
}

/// 64 KiB, the protocol's `guard-envelope` byte limit (`protocol/documents.json`).
pub const DEFAULT_MAX_INPUT_BYTES: usize = Document::GuardEnvelope.limits().max_bytes;
/// 16 KiB, the protocol's `guard-result` byte limit (`protocol/documents.json`).
pub const DEFAULT_MAX_OUTPUT_BYTES: usize = Document::GuardResult.limits().max_bytes;
/// 32 MiB, the low end of the spec's 32–64 MiB range.
pub const DEFAULT_MAX_MEMORY_BYTES: usize = 32 * 1024 * 1024;
/// 1 MiB.
pub const DEFAULT_MAX_KERNEL_BYTES: usize = 1024 * 1024;
/// Wall-clock backstop per guard: half the spec's 100 ms total budget. The reference guard's warm
/// p99 is ~1 ms (see `docs/phase0/sandbox.md`).
pub const DEFAULT_TIMEOUT: Duration = Duration::from_millis(50);
/// Deterministic CPU budget. Measured ~24M fuel/ms in a QuickJS busy loop on the Phase 0 machine,
/// so 500M is ~20 ms: it normally fires before the wall clock, keeping outcomes independent of
/// machine load. The reference guard uses ~0.6M.
pub const DEFAULT_FUEL: u64 = 500_000_000;

impl Default for Limits {
    fn default() -> Self {
        Self {
            max_input_bytes: DEFAULT_MAX_INPUT_BYTES,
            max_output_bytes: DEFAULT_MAX_OUTPUT_BYTES,
            max_memory_bytes: DEFAULT_MAX_MEMORY_BYTES,
            max_kernel_bytes: DEFAULT_MAX_KERNEL_BYTES,
            timeout: DEFAULT_TIMEOUT,
            fuel: Some(DEFAULT_FUEL),
            max_guards: 8,
            total_timeout: Duration::from_millis(100),
            max_reasons: 8,
        }
    }
}

/// Accepted [`Limits::max_input_bytes`]. Values above the protocol's 64 KiB have no effect.
pub const MAX_INPUT_BYTES_RANGE: RangeInclusive<usize> = 1..=16 * 1024 * 1024;
/// Accepted [`Limits::max_output_bytes`]. Values above the protocol's 16 KiB have no effect.
pub const MAX_OUTPUT_BYTES_RANGE: RangeInclusive<usize> = 1..=16 * 1024 * 1024;
/// Accepted [`Limits::max_memory_bytes`]: one wasm page up to the 4 GiB wasm32 address space.
pub const MAX_MEMORY_BYTES_RANGE: RangeInclusive<u64> = 64 * 1024..=4 * 1024 * 1024 * 1024;
/// Accepted [`Limits::max_kernel_bytes`] (host heap, block bookkeeping included).
pub const MAX_KERNEL_BYTES_RANGE: RangeInclusive<usize> = 1024..=64 * 1024 * 1024;
/// Accepted [`Limits::timeout`] and [`Limits::total_timeout`]. The upper bound keeps
/// `Instant + timeout` far from overflow on every platform.
pub const TIMEOUT_RANGE: RangeInclusive<Duration> =
    Duration::from_millis(1)..=Duration::from_secs(60);
/// Accepted `Some` values of [`Limits::fuel`].
pub const FUEL_RANGE: RangeInclusive<u64> = 1..=u64::MAX;
/// Accepted [`Limits::max_guards`].
pub const MAX_GUARDS_RANGE: RangeInclusive<usize> = 1..=64;
/// Accepted [`Limits::max_reasons`]: the protocol allows at most 32 reasons per outcome.
pub const MAX_REASONS_RANGE: RangeInclusive<usize> = 1..=32;

/// A [`Limits`] or [`EngineConfig`](super::EngineConfig) field outside its accepted range.
#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
#[error("{field} is {value}, accepted range is {range}")]
pub struct LimitsError {
    /// Field name.
    pub field: &'static str,
    /// Rejected value, formatted.
    pub value: String,
    /// Accepted range, formatted.
    pub range: String,
}

impl LimitsError {
    /// `Ok` when `value` is in `range`, otherwise an error naming `field`.
    pub(crate) fn check<T: PartialOrd + fmt::Debug>(
        field: &'static str,
        value: &T,
        range: &RangeInclusive<T>,
    ) -> Result<(), Self> {
        if range.contains(value) {
            Ok(())
        } else {
            Err(Self {
                field,
                value: format!("{value:?}"),
                range: format!("{:?}..={:?}", range.start(), range.end()),
            })
        }
    }
}

impl Limits {
    /// Checks every field against its accepted range (the `*_RANGE` constants in this module).
    /// The evaluation entry points call this first; call it at configuration time to fail fast.
    ///
    /// # Errors
    ///
    /// The first field outside its range.
    pub fn validate(&self) -> Result<(), LimitsError> {
        LimitsError::check(
            "max_input_bytes",
            &self.max_input_bytes,
            &MAX_INPUT_BYTES_RANGE,
        )?;
        LimitsError::check(
            "max_output_bytes",
            &self.max_output_bytes,
            &MAX_OUTPUT_BYTES_RANGE,
        )?;
        LimitsError::check(
            "max_memory_bytes",
            &u64::try_from(self.max_memory_bytes).unwrap_or(u64::MAX),
            &MAX_MEMORY_BYTES_RANGE,
        )?;
        LimitsError::check(
            "max_kernel_bytes",
            &self.max_kernel_bytes,
            &MAX_KERNEL_BYTES_RANGE,
        )?;
        LimitsError::check("timeout", &self.timeout, &TIMEOUT_RANGE)?;
        if let Some(fuel) = self.fuel {
            LimitsError::check("fuel", &fuel, &FUEL_RANGE)?;
        }
        LimitsError::check("max_guards", &self.max_guards, &MAX_GUARDS_RANGE)?;
        LimitsError::check("total_timeout", &self.total_timeout, &TIMEOUT_RANGE)?;
        LimitsError::check("max_reasons", &self.max_reasons, &MAX_REASONS_RANGE)?;
        Ok(())
    }
}

/// `now + budget`, or `None` if that is not representable (never for validated limits).
pub(crate) fn deadline_after(budget: Duration) -> Option<Instant> {
    Instant::now().checked_add(budget)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn defaults_are_valid() {
        assert_eq!(Limits::default().validate(), Ok(()));
    }

    #[test]
    fn out_of_range_fields_are_rejected_by_name() {
        let d = Limits::default;
        let cases = [
            (
                "max_input_bytes",
                Limits {
                    max_input_bytes: 0,
                    ..d()
                },
            ),
            (
                "max_output_bytes",
                Limits {
                    max_output_bytes: 0,
                    ..d()
                },
            ),
            (
                "max_memory_bytes",
                Limits {
                    max_memory_bytes: 1,
                    ..d()
                },
            ),
            (
                "max_kernel_bytes",
                Limits {
                    max_kernel_bytes: usize::MAX,
                    ..d()
                },
            ),
            (
                "timeout",
                Limits {
                    timeout: Duration::MAX,
                    ..d()
                },
            ),
            (
                "timeout",
                Limits {
                    timeout: Duration::ZERO,
                    ..d()
                },
            ),
            (
                "fuel",
                Limits {
                    fuel: Some(0),
                    ..d()
                },
            ),
            (
                "max_guards",
                Limits {
                    max_guards: 0,
                    ..d()
                },
            ),
            (
                "total_timeout",
                Limits {
                    total_timeout: Duration::MAX,
                    ..d()
                },
            ),
            (
                "max_reasons",
                Limits {
                    max_reasons: 0,
                    ..d()
                },
            ),
            (
                "max_reasons",
                Limits {
                    max_reasons: 33,
                    ..d()
                },
            ),
        ];
        for (field, limits) in cases {
            let error = limits.validate().unwrap_err();
            assert_eq!(error.field, field, "{error}");
        }
        assert_eq!(Limits { fuel: None, ..d() }.validate(), Ok(()));
    }

    #[test]
    fn validated_timeouts_never_overflow_instant() {
        assert!(deadline_after(*TIMEOUT_RANGE.end()).is_some());
    }
}
