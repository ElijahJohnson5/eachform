//! Per-evaluation store state: kernel buffer, resource limiter and fault bookkeeping.

use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Instant;

use super::kernel::Kernel;

/// A host-detected reason to stop the guest. The first fault wins.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Fault {
    /// Wall-clock deadline passed (epoch callback).
    Timeout,
    /// Caller cancelled (epoch callback).
    Cancelled,
    /// Linear memory would exceed the limit.
    MemoryLimit,
    /// Table, instance or memory count limit.
    ResourceLimit,
    /// Kernel arena cap reached.
    KernelLimit,
    /// Guest tried to set an output larger than the limit.
    OutputTooLarge(u64),
    /// Guest touched kernel memory outside its allocations.
    KernelOutOfBounds,
    /// Guest called a denied capability (clock, randomness, network, vars, config).
    CapabilityDenied(&'static str),
    /// Guest called WASI `proc_exit`.
    Exit(i32),
    /// A host call needed more fuel than was left (host calls are metered too).
    OutOfFuel,
}

/// Cooperative cancellation flag, observed by the guest at the next epoch tick (≤ 1 tick).
#[derive(Debug, Clone, Default)]
pub struct CancelToken(Arc<AtomicBool>);

impl CancelToken {
    /// New, not cancelled.
    #[must_use]
    pub fn new() -> Self {
        Self::default()
    }

    /// Requests cancellation of every evaluation using this token.
    pub fn cancel(&self) {
        self.0.store(true, Ordering::Release);
    }

    /// Whether cancellation was requested.
    #[must_use]
    pub fn is_cancelled(&self) -> bool {
        self.0.load(Ordering::Acquire)
    }
}

/// Enforces the memory limit and records when it is hit, so the trap can be classified.
#[derive(Debug)]
pub(crate) struct Limiter {
    max_memory_bytes: usize,
    max_table_elements: usize,
    pub(crate) hit: Option<Fault>,
}

impl Limiter {
    pub(crate) fn new(max_memory_bytes: usize) -> Self {
        Self {
            max_memory_bytes,
            max_table_elements: 100_000,
            hit: None,
        }
    }
}

impl wasmtime::ResourceLimiter for Limiter {
    // Returning an error (rather than `Ok(false)`) makes a failed `memory.grow` trap, so a guest
    // cannot catch the out-of-memory condition and carry on.
    fn memory_growing(
        &mut self,
        _current: usize,
        desired: usize,
        _maximum: Option<usize>,
    ) -> wasmtime::Result<bool> {
        if desired > self.max_memory_bytes {
            self.hit.get_or_insert(Fault::MemoryLimit);
            return Err(wasmtime::Error::msg("guest memory limit exceeded"));
        }
        Ok(true)
    }

    fn table_growing(
        &mut self,
        _current: usize,
        desired: usize,
        _maximum: Option<usize>,
    ) -> wasmtime::Result<bool> {
        if desired > self.max_table_elements {
            self.hit.get_or_insert(Fault::ResourceLimit);
            return Err(wasmtime::Error::msg("guest table limit exceeded"));
        }
        Ok(true)
    }

    fn instances(&self) -> usize {
        1
    }

    fn tables(&self) -> usize {
        1
    }

    fn memories(&self) -> usize {
        1
    }
}

/// Everything one evaluation owns. Dropped with its store; nothing is reused across calls.
#[derive(Debug)]
pub(crate) struct StoreState {
    pub(crate) kernel: Kernel,
    pub(crate) limiter: Limiter,
    pub(crate) fault: Option<Fault>,
    pub(crate) deadline: Instant,
    pub(crate) cancel: CancelToken,
}

impl StoreState {
    /// Records the first fault and returns an error that unwinds the guest.
    pub(crate) fn fail(&mut self, fault: Fault) -> wasmtime::Error {
        self.fault.get_or_insert(fault);
        wasmtime::Error::msg(format!("sandbox fault: {fault:?}"))
    }
}
