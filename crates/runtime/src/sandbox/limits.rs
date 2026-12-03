//! Per-evaluation budgets (spec §5.3).

use std::time::Duration;

/// Budgets applied to every guard evaluation. Defaults follow spec §5.3.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Limits {
    /// Maximum serialized envelope size. Checked before any guest code runs.
    pub max_input_bytes: usize,
    /// Maximum serialized result size. Enforced by the kernel at `output_set` and again on parse.
    pub max_output_bytes: usize,
    /// Maximum guest linear memory (initial + growth), enforced by a `ResourceLimiter`.
    pub max_memory_bytes: usize,
    /// Maximum host-side kernel buffer (guest `alloc` calls: output, error text, temporaries).
    pub max_kernel_bytes: usize,
    /// Wall-clock deadline per guard, enforced by epoch interruption (instantiation included).
    pub timeout: Duration,
    /// Deterministic instruction budget per guard (Wasmtime fuel). `None` disables it for this
    /// call; the engine must have been built with fuel enabled for `Some` to apply.
    pub fuel: Option<u64>,
    /// Maximum guards evaluated for one hook call; more is `limit_exceeded`.
    pub max_guards: usize,
    /// Total wall-clock budget for all guards of one hook call.
    pub total_timeout: Duration,
    /// Maximum deny reasons returned for one hook call.
    pub max_reasons: usize,
}

/// 64 KiB.
pub const DEFAULT_MAX_INPUT_BYTES: usize = 64 * 1024;
/// 16 KiB.
pub const DEFAULT_MAX_OUTPUT_BYTES: usize = 16 * 1024;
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
