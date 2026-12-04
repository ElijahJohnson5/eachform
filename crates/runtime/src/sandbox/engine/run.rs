//! A single guarded execution of a verified module on the engine's workers, and the
//! classification of its outcome.

use std::time::Instant;

use eachform_protocol::UnavailableKind;
use wasmtime::{Store, Trap, UpdateDeadline};

use super::{GUARD_EXPORT, GuardModule, RunFailure, RunStats};
use crate::sandbox::admission::{Refused, Tenant};
use crate::sandbox::contract::sanitize_detail;
use crate::sandbox::kernel::Kernel;
use crate::sandbox::limits::Limits;
use crate::sandbox::state::{CancelToken, Fault, Limiter, StoreState};

impl GuardModule {
    /// Feature id this handle evaluates for.
    #[must_use]
    pub fn feature(&self) -> &str {
        &self.feature
    }

    /// Content digest of the module.
    #[must_use]
    pub fn digest(&self) -> &str {
        &self.artifact.digest
    }

    /// Runs the guest once on raw input bytes in a fresh instance. Does not validate the input
    /// or the output against the contract (see [`super::evaluate_guard`]).
    ///
    /// The guest runs on one of the engine's worker threads (fixed native stack, at most
    /// [`EngineConfig::max_concurrent`] at once); this call blocks until it finishes, is
    /// withdrawn from the queue at `deadline`/on `cancel`, or is interrupted at `deadline`. Safe
    /// to call from any thread, whatever its stack size. Raw runs are not attributed to a tenant:
    /// they share one admission bucket (capped like a tenant).
    ///
    /// [`EngineConfig::max_concurrent`]: super::EngineConfig::max_concurrent
    /// [`super::evaluate_guard`]: crate::sandbox::evaluate_guard
    pub fn run(
        &self,
        input: &[u8],
        limits: &Limits,
        deadline: Instant,
        cancel: &CancelToken,
    ) -> (Result<Vec<u8>, RunFailure>, RunStats) {
        if let Err(error) = limits.validate() {
            let invalid = failure(
                UnavailableKind::LimitExceeded,
                format!("invalid limits: {error}"),
            );
            return (Err(invalid), RunStats::default());
        }
        let (result, stats) = self.run_then(&None, input.to_vec(), limits, deadline, cancel, |r| r);
        (result.and_then(|r| r), stats)
    }

    /// [`Self::run`] for `tenant` on validated limits, then `then` on the raw result, both on the worker
    /// (so the result is also decoded on a known stack). `Err` when the guest never ran.
    pub(crate) fn run_then<T: Send + 'static>(
        &self,
        tenant: &Tenant,
        input: Vec<u8>,
        limits: &Limits,
        deadline: Instant,
        cancel: &CancelToken,
        then: impl FnOnce(Result<Vec<u8>, RunFailure>) -> T + Send + 'static,
    ) -> (Result<T, RunFailure>, RunStats) {
        let started = Instant::now();
        let job = {
            let module = self.clone();
            let limits = limits.clone();
            let cancel = cancel.clone();
            move || {
                let (result, stats) = module.run_on_worker(input, &limits, deadline, &cancel);
                (then(result), stats)
            }
        };
        let admission = &self.engine.inner.admission;
        let refused = match admission.execute(tenant, deadline, cancel, job) {
            Ok((value, stats)) => {
                // Queue and hand-off time count, as they count against the deadline.
                let elapsed = started.elapsed();
                return (Ok(value), RunStats { elapsed, ..stats });
            }
            Err(refused) => refused_failure(refused, "a guest worker"),
        };
        (Err(refused), RunStats::default())
    }

    /// One execution in a fresh store; runs on a worker thread (see [`Self::run`]).
    fn run_on_worker(
        &self,
        input: Vec<u8>,
        limits: &Limits,
        deadline: Instant,
        cancel: &CancelToken,
    ) -> (Result<Vec<u8>, RunFailure>, RunStats) {
        let started = Instant::now();
        let state = StoreState {
            kernel: Kernel::new(input, limits.max_kernel_bytes, limits.max_output_bytes),
            limiter: Limiter::new(limits.max_memory_bytes),
            fault: None,
            deadline,
            cancel: cancel.clone(),
        };
        let mut store = Store::new(&self.engine.inner.engine, state);
        store.limiter(|s| &mut s.limiter);
        store.set_epoch_deadline(1);
        store.epoch_deadline_callback(|mut ctx| {
            let state = ctx.data_mut();
            if state.cancel.is_cancelled() {
                state.fault.get_or_insert(Fault::Cancelled);
                return Err(Trap::Interrupt.into());
            }
            if Instant::now() >= state.deadline {
                state.fault.get_or_insert(Fault::Timeout);
                return Err(Trap::Interrupt.into());
            }
            Ok(UpdateDeadline::Continue(1))
        });
        let fuel_budget = if self.engine.inner.config.fuel {
            let budget = limits.fuel.unwrap_or(u64::MAX);
            if let Err(e) = store.set_fuel(budget) {
                return (
                    Err(failure(UnavailableKind::Trap, format!("set_fuel: {e:#}"))),
                    RunStats::default(),
                );
            }
            Some(budget)
        } else {
            None
        };

        let result = self.instantiate_and_call(&mut store, cancel, deadline);
        let stats = RunStats {
            elapsed: started.elapsed(),
            linear_memory_bytes: result.as_ref().map_or(0, |(_, mem)| *mem),
            kernel_bytes: store.data().kernel.charged_bytes(),
            fuel_consumed: fuel_budget.and_then(|b| store.get_fuel().ok().map(|left| b - left)),
        };
        let outcome = match result {
            Ok((rc, _)) => finish(store.data(), rc),
            Err(e) => Err(classify(store.data(), &e)),
        };
        (outcome, stats)
    }

    fn instantiate_and_call(
        &self,
        store: &mut Store<StoreState>,
        cancel: &CancelToken,
        deadline: Instant,
    ) -> wasmtime::Result<(i32, usize)> {
        // Fail fast without entering the guest if already cancelled or out of time.
        if cancel.is_cancelled() {
            return Err(store.data_mut().fail(Fault::Cancelled));
        }
        if Instant::now() >= deadline {
            return Err(store.data_mut().fail(Fault::Timeout));
        }
        let instance = self.artifact.pre.instantiate(&mut *store)?;
        let evaluate = instance.get_typed_func::<(), i32>(&mut *store, GUARD_EXPORT)?;
        let rc = evaluate.call(&mut *store, ())?;
        let memory = instance
            .get_memory(&mut *store, "memory")
            .map_or(0, |m| m.data_size(&*store));
        Ok((rc, memory))
    }
}

/// Every diagnostic goes through [`sanitize_detail`]: it may quote guest-controlled text.
fn failure(kind: UnavailableKind, detail: impl Into<String>) -> RunFailure {
    RunFailure {
        kind,
        detail: sanitize_detail(&detail.into()),
    }
}

/// A job that never produced a result: `cancelled`/`timeout` while queued, or `trap` when no
/// worker could run it.
pub(crate) fn refused_failure(refused: Refused, queue: &str) -> RunFailure {
    match refused {
        Refused::Cancelled => failure(
            UnavailableKind::Cancelled,
            format!("cancelled while queued for {queue}"),
        ),
        Refused::Deadline => failure(
            UnavailableKind::Timeout,
            format!("deadline passed while queued for {queue}"),
        ),
        Refused::Failed(detail) => failure(UnavailableKind::Trap, detail),
    }
}

/// Guest returned normally: success needs rc 0, no error and an output.
fn finish(state: &StoreState, rc: i32) -> Result<Vec<u8>, RunFailure> {
    if state.kernel.has_error() {
        let text = state.kernel.error().map_or_else(
            || "<error offset outside the kernel arena>".to_owned(),
            |error| String::from_utf8_lossy(&error[..error.len().min(512)]).into_owned(),
        );
        return Err(failure(
            UnavailableKind::Trap,
            format!("guest error (rc {rc}): {text}"),
        ));
    }
    if rc != 0 {
        return Err(failure(
            UnavailableKind::Trap,
            format!("guest returned {rc}"),
        ));
    }
    match state.kernel.output() {
        Some(output) => Ok(output.to_vec()),
        None => Err(failure(
            UnavailableKind::InvalidOutput,
            "guest set no output",
        )),
    }
}

/// Maps a trap to a contract kind. Host-recorded faults take precedence over the raw error.
fn classify(state: &StoreState, error: &wasmtime::Error) -> RunFailure {
    let fault = state.limiter.hit.or(state.fault);
    match fault {
        Some(Fault::Timeout) => failure(UnavailableKind::Timeout, "wall-clock deadline exceeded"),
        Some(Fault::Cancelled) => failure(UnavailableKind::Cancelled, "cancelled"),
        Some(Fault::MemoryLimit) => failure(
            UnavailableKind::LimitExceeded,
            "guest memory limit exceeded",
        ),
        Some(Fault::ResourceLimit) => failure(
            UnavailableKind::LimitExceeded,
            "guest resource limit exceeded",
        ),
        Some(Fault::KernelLimit) => failure(
            UnavailableKind::LimitExceeded,
            "kernel buffer limit exceeded",
        ),
        Some(Fault::OutputTooLarge(len)) => failure(
            UnavailableKind::InvalidOutput,
            format!("output of {len} bytes exceeds limit"),
        ),
        Some(Fault::KernelOutOfBounds) => {
            failure(UnavailableKind::Trap, "kernel memory access out of bounds")
        }
        Some(Fault::CapabilityDenied(cap)) => {
            failure(UnavailableKind::Trap, format!("capability denied: {cap}"))
        }
        Some(Fault::OutOfFuel) => failure(
            UnavailableKind::Timeout,
            "instruction budget (fuel) exhausted",
        ),
        Some(Fault::Exit(code)) => {
            failure(UnavailableKind::Trap, format!("guest exited with {code}"))
        }
        None => match error.downcast_ref::<Trap>() {
            Some(Trap::OutOfFuel) => failure(
                UnavailableKind::Timeout,
                "instruction budget (fuel) exhausted",
            ),
            // The trap itself (e.g. "wasm trap: call stack exhausted"), without the backtrace.
            Some(trap) => failure(UnavailableKind::Trap, trap.to_string()),
            None => failure(UnavailableKind::Trap, error.root_cause().to_string()),
        },
    }
}
