//! Wasmtime engine, module verification/caching and a single guarded execution.

mod run;

pub(crate) use run::refused_failure;

use std::num::NonZeroUsize;
use std::ops::RangeInclusive;
use std::path::PathBuf;
use std::sync::Arc;
use std::thread;
use std::time::Duration;

use eachform_protocol::UnavailableKind;
use sha2::{Digest, Sha256};
use wasmtime::{
    Config, Engine, ExternType, InstancePre, Linker, Module, OptLevel, ValType, WasmFeatures,
};

use super::admission::Admission;
use super::cache::{CacheLimits, CacheStats, ModuleCache};
use super::compile::{BudgetExceeded, CompileBudget, CompileSlots};
use super::imports::ALLOWED_IMPORTS;
use super::limits::LimitsError;
use super::precheck::{ShapeError, ShapeLimits, check_shape};
use super::state::StoreState;
use super::{compile, imports};

/// Export the host calls: `evaluate() -> i32` (0 = success).
pub const GUARD_EXPORT: &str = "evaluate";
/// Largest module accepted for verification.
pub const MAX_MODULE_BYTES: usize = eachform_protocol::MAX_BLOB_BYTES as usize;
/// Largest wasm stack a guest may use.
pub const MAX_WASM_STACK_BYTES: usize = 512 * 1024;

/// Engine-wide settings (fixed for the engine's lifetime).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct EngineConfig {
    /// Enables Wasmtime fuel metering so [`Limits::fuel`] can be enforced.
    ///
    /// [`Limits::fuel`]: crate::sandbox::Limits::fuel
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
    ///
    /// [`Limits::max_kernel_bytes`]: crate::sandbox::Limits::max_kernel_bytes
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
