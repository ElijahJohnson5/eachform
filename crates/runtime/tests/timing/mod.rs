//! Time in runtime tests (policy: `docs/testing.md`, "How we test timing").
//!
//! `mise run check` must pass on a saturated machine (parallel agents, Docker builds, slow CI
//! runners), so a default test proves *what* stopped an execution (the typed outcome kind, the
//! fault detail, fuel consumed, a cache counter) and bounds wall time only by [`NOT_HUNG`]: long
//! enough that load never reaches it, short enough that a hang fails with a message instead of
//! stalling the gate.
//!
//! Latency claims (a guard is stopped within a second of its deadline, a cache hit is cheaper than
//! a compile, ...) are separate `strict_timing_*` tests, `#[ignore]`d in the gate and run one at a
//! time on a quiet machine by `mise run test:timing`. They share their body with the default test
//! and keep the original wall-clock bounds.
#![allow(
    dead_code,
    unreachable_pub,
    reason = "test helpers; each test binary uses a different subset"
)]

use std::time::Duration;

/// Ceiling for "terminated, not hung" in the default gate. Every measured section is far below it
/// on an idle machine (milliseconds to a few seconds); a test that reaches it is stuck.
pub const NOT_HUNG: Duration = Duration::from_secs(30);

/// Process CPU time (all threads) so far. A CPU-cost claim measured with it does not depend on how
/// often the scheduler runs this process, unlike wall time.
#[cfg(unix)]
pub fn process_cpu_time() -> Duration {
    let now = rustix::time::clock_gettime(rustix::time::ClockId::ProcessCPUTime);
    Duration::new(
        u64::try_from(now.tv_sec).unwrap_or_default(),
        u32::try_from(now.tv_nsec).unwrap_or_default(),
    )
}
