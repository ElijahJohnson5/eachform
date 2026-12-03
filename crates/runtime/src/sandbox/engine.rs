//! Wasmtime engine, module verification/caching and a single guarded execution.

use std::num::NonZeroUsize;
use std::ops::RangeInclusive;
use std::path::PathBuf;
use std::sync::Arc;
use std::thread;
use std::time::{Duration, Instant};

use adaptive_protocol::UnavailableKind;
use sha2::{Digest, Sha256};
use wasmtime::{
    Config, Engine, ExternType, InstancePre, Linker, Module, OptLevel, Store, Trap, UpdateDeadline,
    ValType, WasmFeatures,
};

use super::admission::{Admission, Refused, Tenant};
use super::cache::{CacheLimits, CacheStats, ModuleCache};
use super::compile::{self, BudgetExceeded, CompileBudget, CompileSlots};
use super::contract::sanitize_detail;
use super::imports::{self, ALLOWED_IMPORTS};
use super::kernel::Kernel;
use super::limits::{Limits, LimitsError};
use super::precheck::{ShapeError, ShapeLimits, check_shape};
use super::state::{CancelToken, Fault, Limiter, StoreState};

/// Export the host calls: `evaluate() -> i32` (0 = success).
pub const GUARD_EXPORT: &str = "evaluate";
/// Largest module accepted for verification.
pub const MAX_MODULE_BYTES: usize = adaptive_protocol::MAX_BLOB_BYTES as usize;
/// Largest wasm stack a guest may use.
pub const MAX_WASM_STACK_BYTES: usize = 512 * 1024;

/// Engine-wide settings (fixed for the engine's lifetime).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct EngineConfig {
    /// Enables Wasmtime fuel metering so [`Limits::fuel`] can be enforced.
    pub fuel: bool,
    /// Epoch tick; bounds timeout and cancellation latency.
    pub epoch_tick: Duration,
    /// Maximum guest executions running at once, which is also the maximum number of guest
    /// worker threads (spawned on demand); more queue (queue time counts against the deadline).
    /// Defaults to the available parallelism.
    pub max_concurrent: usize,
    /// Maximum guest executions of one tenant (the validated envelope's `context.appId` and
    /// `context.tenantId`) running at once; that tenant's further work waits in its own queue
    /// while other tenants are served round-robin. `None` (default) is half of
    /// [`Self::max_concurrent`], at least 1. `Some(n)` must be in `1..=max_concurrent`.
    pub max_concurrent_per_tenant: Option<usize>,
    /// Budget for compiling a module the engine has not compiled before (H1a).
    pub compile: CompileBudget,
    /// Structural limits checked before compiling (H1a).
    pub shape: ShapeLimits,
    /// Bounds on the compiled-module cache (H1a).
    pub cache: CacheLimits,
}

impl Default for EngineConfig {
    fn default() -> Self {
        Self {
            fuel: true,
            epoch_tick: Duration::from_millis(1),
            max_concurrent: thread::available_parallelism().map_or(4, NonZeroUsize::get),
            max_concurrent_per_tenant: None,
            compile: CompileBudget::default(),
            shape: ShapeLimits::default(),
            cache: CacheLimits::default(),
        }
    }
}

/// Accepted [`EngineConfig::epoch_tick`].
pub const EPOCH_TICK_RANGE: RangeInclusive<Duration> =
    Duration::from_micros(100)..=Duration::from_secs(1);
/// Accepted [`EngineConfig::max_concurrent`].
pub const MAX_CONCURRENT_RANGE: RangeInclusive<usize> = 1..=1024;

impl EngineConfig {
    /// Checks every field against its accepted range. [`SandboxEngine::new`] calls this and
    /// returns the [`LimitsError`] (downcastable from the `wasmtime::Error`).
    ///
    /// # Errors
    ///
    /// The first field outside its range.
    pub fn validate(&self) -> Result<(), LimitsError> {
        LimitsError::check("epoch_tick", &self.epoch_tick, &EPOCH_TICK_RANGE)?;
        LimitsError::check(
            "max_concurrent",
            &self.max_concurrent,
            &MAX_CONCURRENT_RANGE,
        )?;
        if let Some(per_tenant) = self.max_concurrent_per_tenant {
            LimitsError::check(
                "max_concurrent_per_tenant",
                &per_tenant,
                &(1..=self.max_concurrent),
            )?;
        }
        Ok(())
    }

    /// The effective per-tenant concurrency cap.
    #[must_use]
    pub fn per_tenant_cap(&self) -> usize {
        self.max_concurrent_per_tenant
            .unwrap_or(self.max_concurrent / 2)
            .clamp(1, self.max_concurrent.max(1))
    }
}

/// Why a module was rejected. Rejected modules never execute.
#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
pub enum VerifyError {
    /// Larger than [`MAX_MODULE_BYTES`].
    #[error("module is {0} bytes, limit is {MAX_MODULE_BYTES}")]
    TooLarge(usize),
    /// Invalid wasm, or uses a disabled feature (threads, SIMD, memory64, GC, ...).
    #[error("module failed to compile: {0}")]
    Compile(String),
    /// Imports something outside [`ALLOWED_IMPORTS`] (or a non-function import).
    #[error("forbidden import {module}::{name}")]
    ForbiddenImport {
        /// Import module.
        module: String,
        /// Import name.
        name: String,
    },
    /// An allowed import with the wrong signature, or another link failure.
    #[error("module failed to link: {0}")]
    Link(String),
    /// Missing `memory` or `evaluate: () -> i32` export.
    #[error("module does not export {0}")]
    MissingExport(&'static str),
    /// The module's structure exceeds [`EngineConfig::shape`]; nothing was compiled.
    #[error(transparent)]
    Shape(#[from] ShapeError),
    /// Compiling the module exceeded [`EngineConfig::compile`]; the probe was stopped.
    #[error(transparent)]
    CompileBudget(#[from] BudgetExceeded),
    /// The compile probe could not run or failed unexpectedly (fails closed).
    #[error("compile probe failed: {0}")]
    Probe(String),
}

struct EngineInner {
    engine: Engine,
    linker: Linker<StoreState>,
    config: EngineConfig,
    cache: ModuleCache<ModuleArtifact>,
    compile_slots: CompileSlots,
    /// The budget-probe binary, or why none was found (every compile then fails closed).
    probe_program: Result<PathBuf, String>,
    admission: Admission,
}

/// Shared, thread-safe sandbox engine. Create one per process and reuse it.
#[derive(Clone)]
pub struct SandboxEngine {
    inner: Arc<EngineInner>,
}

impl std::fmt::Debug for SandboxEngine {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("SandboxEngine")
            .field("config", &self.inner.config)
            .finish_non_exhaustive()
    }
}

impl SandboxEngine {
    /// Builds the engine with a minimal wasm feature set and starts the epoch ticker thread.
    pub fn new(config: EngineConfig) -> wasmtime::Result<Self> {
        config.validate().map_err(wasmtime::Error::new)?;
        let engine = Engine::new(&wasm_config(config.fuel))?;
        let mut linker = Linker::new(&engine);
        imports::define(&mut linker)?;

        let weak = engine.weak();
        let tick = config.epoch_tick;
        thread::Builder::new()
            .name("guard-epoch-ticker".into())
            .spawn(move || {
                while let Some(engine) = weak.upgrade() {
                    engine.increment_epoch();
                    drop(engine);
                    thread::sleep(tick);
                }
            })?;

        let admission = Admission::new(
            "guard-worker",
            config.max_concurrent,
            config.per_tenant_cap(),
        );
        Ok(Self {
            inner: Arc::new(EngineInner {
                engine,
                linker,
                cache: ModuleCache::new(config.cache),
                compile_slots: CompileSlots::new(config.compile.max_concurrent),
                probe_program: compile::resolve_probe_program(
                    config.compile.probe_program.as_deref(),
                ),
                config,
                admission,
            }),
        })
    }

    /// Engine settings.
    #[must_use]
    pub fn config(&self) -> &EngineConfig {
        &self.inner.config
    }

    /// Verifies and precompiles a guard, or returns the cached artifact for identical bytes.
    /// The cache is keyed by content digest; `feature` is attached per returned handle.
    ///
    /// Concurrent loads of the same bytes compile once (the others wait for that result). A
    /// module not in the cache is pre-checked ([`EngineConfig::shape`]) and compiled under
    /// [`EngineConfig::compile`]; see [`Self::load_uncached`].
    pub fn load(&self, feature: &str, wasm: &[u8]) -> Result<GuardModule, VerifyError> {
        let digest = digest(wasm);
        let artifact = self.inner.cache.get_or_load(&digest, || {
            let artifact = self.verify(wasm, digest.clone())?;
            let weight = artifact.approx_bytes(wasm.len());
            Ok((artifact, weight))
        })?;
        Ok(GuardModule {
            engine: self.clone(),
            feature: feature.to_owned(),
            artifact,
        })
    }

    /// Verifies and compiles without touching the cache (used to measure cold starts).
    ///
    /// Same checks as [`Self::load`]: size, structural pre-check, a budget probe in a
    /// resource-limited child process, then the in-process compile, holding one of
    /// [`CompileBudget::max_concurrent`] compile slots throughout.
    pub fn load_uncached(&self, feature: &str, wasm: &[u8]) -> Result<GuardModule, VerifyError> {
        let artifact = Arc::new(self.verify(wasm, digest(wasm))?);
        Ok(GuardModule {
            engine: self.clone(),
            feature: feature.to_owned(),
            artifact,
        })
    }

    /// Module cache counters: hits (including single-flight waiters), misses (compiles),
    /// evictions and the current size.
    #[must_use]
    pub fn cache_stats(&self) -> CacheStats {
        self.inner.cache.stats()
    }

    fn verify(&self, wasm: &[u8], digest: String) -> Result<ModuleArtifact, VerifyError> {
        if wasm.len() > MAX_MODULE_BYTES {
            return Err(VerifyError::TooLarge(wasm.len()));
        }
        check_shape(wasm, &self.inner.config.shape)?;
        let module = {
            let _slot = self.inner.compile_slots.acquire();
            // Linear-time validation first, so invalid modules never reach the probe.
            Module::validate(&self.inner.engine, wasm)
                .map_err(|e| VerifyError::Compile(format!("{e:#}")))?;
            let program = self
                .inner
                .probe_program
                .as_ref()
                .map_err(|e| VerifyError::Probe(e.clone()))?;
            compile::probe(
                program,
                wasm,
                &self.inner.config.compile,
                self.inner.config.fuel,
            )?;
            // The probe compiled these bytes with the same settings within budget.
            Module::from_binary(&self.inner.engine, wasm)
                .map_err(|e| VerifyError::Compile(format!("{e:#}")))?
        };
        for import in module.imports() {
            let allowed = ALLOWED_IMPORTS.contains(&(import.module(), import.name()));
            if !allowed || !matches!(import.ty(), ExternType::Func(_)) {
                return Err(VerifyError::ForbiddenImport {
                    module: import.module().to_owned(),
                    name: import.name().to_owned(),
                });
            }
        }
        match module.get_export(GUARD_EXPORT) {
            Some(ExternType::Func(ty))
                if ty.params().len() == 0
                    && ty.results().len() == 1
                    && matches!(ty.results().next(), Some(ValType::I32)) => {}
            _ => return Err(VerifyError::MissingExport("evaluate: () -> i32")),
        }
        if !matches!(module.get_export("memory"), Some(ExternType::Memory(_))) {
            return Err(VerifyError::MissingExport("memory"));
        }
        let pre = self
            .inner
            .linker
            .instantiate_pre(&module)
            .map_err(|e| VerifyError::Link(format!("{e:#}")))?;
        Ok(ModuleArtifact { digest, pre })
    }
}

/// Wasmtime settings shared by the engine and the compile probe, so the probe compiles with the
/// same code generation as the serving process.
pub(crate) fn wasm_config(fuel: bool) -> Config {
    let mut wasm = Config::new();
    wasm.epoch_interruption(true)
        .consume_fuel(fuel)
        .max_wasm_stack(MAX_WASM_STACK_BYTES)
        .cranelift_opt_level(OptLevel::Speed)
        // Determinism: canonical NaNs, no SIMD. Threads/shared memory are compiled out
        // (the `threads` cargo feature is off).
        .cranelift_nan_canonicalization(true)
        .wasm_simd(false)
        .wasm_relaxed_simd(false)
        // Only what extism-js output needs (MVP + bulk memory and friends).
        .wasm_bulk_memory(true)
        .wasm_multi_value(true)
        .wasm_features(
            WasmFeatures::REFERENCE_TYPES
                | WasmFeatures::FUNCTION_REFERENCES
                | WasmFeatures::EXCEPTIONS
                | WasmFeatures::LEGACY_EXCEPTIONS
                | WasmFeatures::THREADS
                | WasmFeatures::SHARED_EVERYTHING_THREADS,
            false,
        )
        .wasm_gc(false)
        .wasm_tail_call(false)
        .wasm_multi_memory(false)
        .wasm_memory64(false)
        .wasm_wide_arithmetic(false)
        .wasm_extended_const(false)
        .wasm_custom_page_sizes(false)
        .wasm_stack_switching(false);
    wasm
}

/// `sha256:<hex>` of the module bytes.
#[must_use]
pub fn digest(wasm: &[u8]) -> String {
    let hash = Sha256::digest(wasm);
    let mut out = String::with_capacity(7 + hash.len() * 2);
    out.push_str("sha256:");
    for byte in hash {
        out.push(char::from_digit(u32::from(byte >> 4), 16).unwrap_or('0'));
        out.push(char::from_digit(u32::from(byte & 0xf), 16).unwrap_or('0'));
    }
    out
}

struct ModuleArtifact {
    digest: String,
    pre: InstancePre<StoreState>,
}

impl ModuleArtifact {
    /// Approximate memory held: the compiled image plus the module bytes (data segments are
    /// kept for instantiation).
    fn approx_bytes(&self, wasm_len: usize) -> u64 {
        let image = self.pre.module().image_range();
        let image = image.end.addr().saturating_sub(image.start.addr());
        u64::try_from(image.saturating_add(wasm_len)).unwrap_or(u64::MAX)
    }
}

/// A verified, precompiled guard bound to a feature id. Cheap to clone; immutable.
/// Every evaluation gets a fresh store and instance from it.
#[derive(Clone)]
pub struct GuardModule {
    engine: SandboxEngine,
    feature: String,
    artifact: Arc<ModuleArtifact>,
}

impl std::fmt::Debug for GuardModule {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("GuardModule")
            .field("feature", &self.feature)
            .field("digest", &self.artifact.digest)
            .finish_non_exhaustive()
    }
}

/// Measurements from one execution.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct RunStats {
    /// Instantiate + call, wall clock.
    pub elapsed: Duration,
    /// Guest linear memory size at the end (bytes).
    pub linear_memory_bytes: usize,
    /// Kernel bytes charged against [`Limits::max_kernel_bytes`]: block data rounded up to 16
    /// bytes plus 48 bytes of bookkeeping per block.
    pub kernel_bytes: usize,
    /// Fuel consumed, when metering is on.
    pub fuel_consumed: Option<u64>,
}

/// A failed execution: classification plus a host-side diagnostic.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RunFailure {
    /// Contract failure class.
    pub kind: UnavailableKind,
    /// Diagnostic, sanitized by [`sanitize_detail`](super::sanitize_detail) (one line, no control
    /// or bidi characters, bounded). May still quote guest text: keep it out of browser responses.
    pub detail: String,
}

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
