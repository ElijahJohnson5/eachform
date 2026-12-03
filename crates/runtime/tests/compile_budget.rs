//! H1a: compiling untrusted modules is bounded (review findings F1 and F8).
//!
//! - Structural pre-check rejects each over-limit shape before anything compiles.
//! - The budget probe (a resource-limited `adaptive-runtime __compile-probe` child) stops slow
//!   or memory-hungry compiles with a typed error, quickly.
//! - Concurrent loads of one module compile once; compilation concurrency is bounded.
//! - The module cache is bounded and evicts; evicted modules in use stay valid.
//! - The real QuickJS guests still load under the default budget.
#![allow(
    clippy::expect_used,
    clippy::panic,
    clippy::unwrap_used,
    clippy::print_stderr,
    clippy::needless_pass_by_value,
    reason = "integration tests; clippy.toml's allow-*-in-tests only covers #[test] fns"
)]

mod common;
mod timing;

use std::fmt::Write as _;
use std::path::PathBuf;
use std::sync::Barrier;
use std::thread;
use std::time::{Duration, Instant};

use adaptive_runtime::sandbox::precheck::module_shape;
use adaptive_runtime::sandbox::{
    BudgetExceeded, CacheLimits, CompileBudget, EngineConfig, GuardOutcome, Limits, SandboxEngine,
    ShapeError, ShapeLimit, ShapeLimits, VerifyError, evaluate_guard,
};
use common::*;
use serde_json::json;
use timing::NOT_HUNG;

const GUESTS: [&str; 4] = ["allow-all", "before-complete", "deny-all", "hostile"];

/// The `adaptive-runtime` binary Cargo built for this test run.
fn probe_program() -> PathBuf {
    PathBuf::from(env!("CARGO_BIN_EXE_adaptive-runtime"))
}

fn engine_with(compile: CompileBudget, shape: ShapeLimits, cache: CacheLimits) -> SandboxEngine {
    SandboxEngine::new(EngineConfig {
        compile: CompileBudget {
            probe_program: Some(probe_program()),
            ..compile
        },
        shape,
        cache,
        ..EngineConfig::default()
    })
    .unwrap()
}

/// One function with `n` i32 locals and `n` small branchy blocks (the review's F1 shape):
/// Cranelift's cost is superlinear in it (110 KB at n = 5000: 3-6 s, 0.8 GB).
fn regalloc_bomb(n: usize) -> Vec<u8> {
    let mut body = String::new();
    for b in 0..n {
        let write = (b * 7 + 3) % n;
        write!(
            body,
            "(block (br_if 0 (local.get {b})) (local.set {write} (i32.add (local.get {b}) (local.get {write}))))"
        )
        .unwrap();
    }
    let wat = format!(
        r#"(module (memory (export "memory") 1)
          (func (export "evaluate") (result i32) (local {locals}) {body} (i32.const 0)))"#,
        locals = "i32 ".repeat(n)
    );
    wat::parse_str(wat).unwrap()
}

/// A valid guard that allows; `tag` makes distinct modules (and digests).
fn allow_guard(tag: usize) -> Vec<u8> {
    wat::parse_str(wat_guard("", &format!("(drop (i32.const {tag}))"))).unwrap()
}

fn input() -> Vec<u8> {
    envelope("tenant-a", json!({}))
}

/// The default compile budget with [`TEST_COMPILE_WALL`]: tests that are not about the wall
/// budget must not fail because a saturated machine compiled slowly (the CPU budget still binds).
fn test_budget() -> CompileBudget {
    CompileBudget {
        wall_time: TEST_COMPILE_WALL,
        ..CompileBudget::default()
    }
}

/// Production limits with a wall clock a loaded machine cannot reach: these tests are about
/// compiling, and a 50 ms deadline on a process's first evaluation flakes under load.
fn run_limits() -> Limits {
    Limits {
        timeout: Duration::from_secs(10),
        total_timeout: Duration::from_secs(20),
        ..Limits::default()
    }
}

#[track_caller]
fn assert_budget(result: Result<impl std::fmt::Debug, VerifyError>, expected: BudgetExceeded) {
    match result {
        Err(VerifyError::CompileBudget(got)) => assert_eq!(got, expected),
        other => panic!("expected {expected:?}, got {other:?}"),
    }
}

// --- pre-check -------------------------------------------------------------------------------

#[test]
fn precheck_rejects_each_limit_before_compiling() {
    type Tighten = fn(&mut ShapeLimits);
    let cases: [(ShapeLimit, &str, Tighten); 11] = [
        (
            ShapeLimit::Functions,
            "(module (func) (func) (func))",
            |l| l.max_functions = 2,
        ),
        (
            ShapeLimit::FunctionBodyBytes,
            "(module (func nop nop nop nop nop nop nop nop nop nop nop nop nop nop nop nop))",
            |l| l.max_function_body_bytes = 16,
        ),
        (
            ShapeLimit::LocalsPerFunction,
            "(module (func (local i32) (local i64 f32)))",
            |l| l.max_locals_per_function = 2,
        ),
        (
            ShapeLimit::ControlDepth,
            "(module (func (block (loop (if (i32.const 0) (then nop))))))",
            |l| l.max_control_depth = 3,
        ),
        (ShapeLimit::CodeBytes, "(module (func) (func))", |l| {
            l.max_code_bytes = 4
        }),
        (
            ShapeLimit::DataBytes,
            r#"(module (memory 1) (data (i32.const 0) "abc") (data (i32.const 8) "def"))"#,
            |l| l.max_data_bytes = 5,
        ),
        (
            ShapeLimit::DataSegments,
            r#"(module (memory 1) (data (i32.const 0) "a") (data (i32.const 1) "b") (data (i32.const 2) "c"))"#,
            |l| l.max_data_segments = 2,
        ),
        (
            ShapeLimit::ElementItems,
            "(module (table 4 funcref) (func $f) (elem (i32.const 0) $f $f) (elem (i32.const 2) $f))",
            |l| l.max_element_items = 2,
        ),
        (
            ShapeLimit::Types,
            "(module (type (func)) (type (func (param i32))) (type (func (param i64))))",
            |l| l.max_types = 2,
        ),
        (
            ShapeLimit::Globals,
            "(module (global i32 (i32.const 0)) (global i32 (i32.const 1)) (global i32 (i32.const 2)))",
            |l| l.max_globals = 2,
        ),
        (
            ShapeLimit::Exports,
            r#"(module (func $f) (export "a" (func $f)) (export "b" (func $f)) (export "c" (func $f)))"#,
            |l| l.max_exports = 2,
        ),
    ];
    // A probe that cannot run: anything that got past the pre-check would fail with `Probe`.
    let unreachable_probe = CompileBudget {
        probe_program: Some(PathBuf::from("/nonexistent/adaptive-runtime")),
        ..CompileBudget::default()
    };
    for (limit, wat, tighten) in cases {
        let mut shape = ShapeLimits::UNLIMITED;
        tighten(&mut shape);
        let engine = SandboxEngine::new(EngineConfig {
            compile: unreachable_probe.clone(),
            shape,
            ..EngineConfig::default()
        })
        .unwrap();
        let wasm = wat::parse_str(wat).unwrap();
        match engine.load("shape", &wasm) {
            Err(VerifyError::Shape(ShapeError { limit: got, .. })) => {
                assert_eq!(got, limit, "{wat}");
            }
            other => panic!("{limit:?}: expected a shape error, got {other:?}"),
        }
        // The same module passes the pre-check with that limit lifted (and then needs the probe).
        let lifted = SandboxEngine::new(EngineConfig {
            compile: unreachable_probe.clone(),
            shape: ShapeLimits::UNLIMITED,
            ..EngineConfig::default()
        })
        .unwrap();
        assert!(
            !matches!(lifted.load("shape", &wasm), Err(VerifyError::Shape(_))),
            "{limit:?}"
        );
    }
}

#[test]
fn default_shape_limits_admit_real_guests_and_reject_the_f1_bombs() {
    let limits = ShapeLimits::default();
    for name in GUESTS {
        let shape = module_shape(&guest_bytes(name)).unwrap();
        eprintln!("{name}: {shape:?}");
        adaptive_runtime::sandbox::precheck::check_shape(&guest_bytes(name), &limits).unwrap();
    }
    // The review's regalloc bomb and 300k trivial functions are shapes no guest has. The typed
    // limit shows which check rejected each (nothing is compiled); the time is only bounded by
    // NOT_HUNG, as a 5 s bound on the checks still failed on a saturated machine.
    let bomb = regalloc_bomb(5_000);
    let many = wat::parse_str(format!("(module {})", "(func)".repeat(300_000))).unwrap();
    let started = Instant::now();
    assert!(matches!(
        adaptive_runtime::sandbox::precheck::check_shape(&bomb, &limits),
        Err(VerifyError::Shape(ShapeError {
            limit: ShapeLimit::LocalsPerFunction,
            ..
        }))
    ));
    assert!(matches!(
        adaptive_runtime::sandbox::precheck::check_shape(&many, &limits),
        Err(VerifyError::Shape(ShapeError {
            limit: ShapeLimit::Functions,
            ..
        }))
    ));
    assert!(started.elapsed() < NOT_HUNG, "{:?}", started.elapsed());
}

// --- budget probe ----------------------------------------------------------------------------

/// A 300 ms wall budget on the bomb (3-6 s to compile): returns how long the rejection took.
/// The typed `WallTime` error shows which bound stopped the probe; load only delays the kill.
fn wall_clock_budget_stops_a_slow_compile() -> Duration {
    let wall = Duration::from_millis(300);
    let engine = engine_with(
        CompileBudget {
            wall_time: wall,
            ..CompileBudget::default()
        },
        ShapeLimits::UNLIMITED,
        CacheLimits::default(),
    );
    let started = Instant::now();
    let result = engine.load("bomb", &regalloc_bomb(5_000));
    let elapsed = started.elapsed();
    eprintln!("wall budget {wall:?}: rejected in {elapsed:?}");
    assert_budget(result, BudgetExceeded::WallTime(wall));
    assert!(elapsed >= wall, "{elapsed:?}");
    // Nothing was cached; the engine still loads and runs other modules.
    assert_eq!(engine.cache_stats().cached_modules, 0);
    let module = engine.load("ok", &allow_guard(0)).unwrap();
    assert_eq!(
        evaluate_guard(&module, &input(), &run_limits()),
        GuardOutcome::Allowed
    );
    elapsed
}

#[test]
fn probe_wall_clock_budget_stops_a_slow_compile_quickly() {
    let elapsed = wall_clock_budget_stops_a_slow_compile();
    assert!(elapsed < NOT_HUNG, "{elapsed:?}");
}

#[test]
#[ignore = "strict timing: run on a quiet machine with `mise run test:timing`"]
fn strict_timing_probe_wall_clock_budget_stops_a_slow_compile_quickly() {
    let elapsed = wall_clock_budget_stops_a_slow_compile();
    assert!(elapsed < Duration::from_secs(2), "{elapsed:?}");
}

#[test]
fn probe_cpu_budget_stops_a_slow_compile() {
    let cpu = Duration::from_secs(1);
    let engine = engine_with(
        CompileBudget {
            wall_time: TEST_COMPILE_WALL,
            cpu_time: cpu,
            ..CompileBudget::default()
        },
        ShapeLimits::UNLIMITED,
        CacheLimits::default(),
    );
    let started = Instant::now();
    let result = engine.load("bomb", &regalloc_bomb(5_000));
    eprintln!("cpu budget {cpu:?}: rejected in {:?}", started.elapsed());
    assert_budget(result, BudgetExceeded::CpuTime(cpu));
    // RLIMIT_CPU fires after ~1 s of CPU, however long a loaded machine takes to give it that.
    assert!(started.elapsed() < NOT_HUNG, "{:?}", started.elapsed());
}

#[test]
#[cfg(unix)]
fn probe_memory_budget_stops_a_memory_hungry_compile() {
    let memory = 256 * 1024 * 1024;
    let engine = engine_with(
        CompileBudget {
            wall_time: TEST_COMPILE_WALL,
            cpu_time: TEST_COMPILE_WALL,
            memory_bytes: memory,
            ..CompileBudget::default()
        },
        ShapeLimits::UNLIMITED,
        CacheLimits::default(),
    );
    let started = Instant::now();
    let result = engine.load("bomb", &regalloc_bomb(5_000));
    eprintln!(
        "memory budget {memory}: rejected in {:?}",
        started.elapsed()
    );
    assert_budget(result, BudgetExceeded::Memory(memory));
    // The same budget is plenty for the 2.4 MB reference guard.
    engine
        .load("reference", &guest_bytes("before-complete"))
        .unwrap();
}

#[test]
fn missing_or_wrong_probe_binary_fails_closed() {
    let wasm = allow_guard(0);
    let missing = SandboxEngine::new(EngineConfig {
        compile: CompileBudget {
            probe_program: Some(PathBuf::from("/nonexistent/adaptive-runtime")),
            ..CompileBudget::default()
        },
        ..EngineConfig::default()
    })
    .unwrap();
    assert!(matches!(
        missing.load("x", &wasm),
        Err(VerifyError::Probe(_))
    ));
    // A program that exits 0 without speaking the probe protocol is not a pass.
    #[cfg(unix)]
    for program in ["/bin/true", "/bin/false"] {
        let wrong = SandboxEngine::new(EngineConfig {
            compile: CompileBudget {
                probe_program: Some(PathBuf::from(program)),
                ..CompileBudget::default()
            },
            ..EngineConfig::default()
        })
        .unwrap();
        assert!(
            matches!(wrong.load("x", &wasm), Err(VerifyError::Probe(_))),
            "{program}"
        );
    }
}

#[test]
fn invalid_modules_are_rejected_without_a_probe() {
    // Validation runs before the probe, so even an unreachable probe reports `Compile`.
    let engine = SandboxEngine::new(EngineConfig {
        compile: CompileBudget {
            probe_program: Some(PathBuf::from("/nonexistent/adaptive-runtime")),
            ..CompileBudget::default()
        },
        ..EngineConfig::default()
    })
    .unwrap();
    let invalid = wat::parse_str(r#"(module (func (export "evaluate") (result i32)))"#).unwrap();
    assert!(matches!(
        engine.load("x", &invalid),
        Err(VerifyError::Compile(_))
    ));
}

// --- real guests -----------------------------------------------------------------------------

/// The real guests compile under `budget` and run.
fn real_guests_load(budget: CompileBudget) {
    let engine = engine_with(budget, ShapeLimits::default(), CacheLimits::default());
    for name in GUESTS {
        let started = Instant::now();
        let module = engine.load_uncached(name, &guest_bytes(name)).unwrap();
        eprintln!(
            "{name}: precheck + probe + compile in {:?}",
            started.elapsed()
        );
        assert!(module.digest().starts_with("sha256:"));
    }
    let module = engine
        .load("installation-compliance", &guest_bytes("before-complete"))
        .unwrap();
    let allowed = envelope("tenant-a", job("commercial", 500_000, 3, true, None));
    let outcome = evaluate_guard(&module, &allowed, &run_limits());
    assert!(
        matches!(outcome, GuardOutcome::Allowed | GuardOutcome::Denied { .. }),
        "{outcome:?}"
    );
}

/// The default CPU and memory budgets admit the real guests; the wall clock is a backstop.
#[test]
fn real_guests_load_under_the_default_budget() {
    real_guests_load(test_budget());
}

/// The default 30 s wall clock too (probe ~2 s on a quiet machine).
#[test]
#[ignore = "strict timing: run on a quiet machine with `mise run test:timing`"]
fn strict_timing_real_guests_load_under_the_default_wall_budget() {
    real_guests_load(CompileBudget::default());
}

// --- single flight, concurrency, cache -------------------------------------------------------

#[test]
fn concurrent_loads_of_one_digest_compile_once() {
    let engine = engine_with(
        test_budget(),
        ShapeLimits::default(),
        CacheLimits::default(),
    );
    let wasm = guest_bytes("before-complete");
    let callers = 8;
    let barrier = Barrier::new(callers);
    let digests: Vec<String> = thread::scope(|scope| {
        let handles: Vec<_> = (0..callers)
            .map(|i| {
                let (engine, wasm, barrier) = (&engine, &wasm, &barrier);
                scope.spawn(move || {
                    barrier.wait();
                    let module = engine.load(&format!("feature-{i}"), wasm).unwrap();
                    assert_eq!(module.feature(), format!("feature-{i}"));
                    module.digest().to_owned()
                })
            })
            .collect();
        handles.into_iter().map(|h| h.join().unwrap()).collect()
    });
    assert!(digests.windows(2).all(|w| w[0] == w[1]));
    let stats = engine.cache_stats();
    eprintln!("{stats:?}");
    assert_eq!(stats.misses, 1, "{stats:?}");
    assert_eq!(stats.hits, 7, "{stats:?}");
    assert_eq!(stats.cached_modules, 1);
}

#[test]
fn compilation_concurrency_is_bounded() {
    // Three distinct slow modules, each stopped at the wall budget. With one compile slot they
    // run one after another, so the batch cannot finish before three budgets have passed.
    let wall = Duration::from_millis(300);
    let engine = engine_with(
        CompileBudget {
            wall_time: wall,
            max_concurrent: 1,
            ..CompileBudget::default()
        },
        ShapeLimits::UNLIMITED,
        CacheLimits::default(),
    );
    let bombs: Vec<Vec<u8>> = (0..3).map(|i| regalloc_bomb(5_000 + i)).collect();
    let started = Instant::now();
    thread::scope(|scope| {
        for bomb in &bombs {
            let engine = &engine;
            scope.spawn(move || {
                assert_budget(engine.load("bomb", bomb), BudgetExceeded::WallTime(wall))
            });
        }
    });
    let elapsed = started.elapsed();
    eprintln!("3 x {wall:?} budget with 1 slot: {elapsed:?}");
    assert!(elapsed >= wall * 3, "{elapsed:?}");
}

#[test]
fn module_cache_is_bounded_and_evicted_modules_stay_valid() {
    let engine = engine_with(
        test_budget(),
        ShapeLimits::default(),
        CacheLimits {
            max_modules: 2,
            ..CacheLimits::default()
        },
    );
    let first = engine.load("first", &allow_guard(0)).unwrap();
    engine.load("second", &allow_guard(1)).unwrap();
    engine.load("third", &allow_guard(2)).unwrap();
    let stats = engine.cache_stats();
    assert_eq!((stats.cached_modules, stats.evictions), (2, 1), "{stats:?}");
    assert!(stats.cached_bytes > 0);

    // The evicted module still runs for whoever holds it.
    assert_eq!(
        evaluate_guard(&first, &input(), &run_limits()),
        GuardOutcome::Allowed
    );
    // Loading it again compiles again (and evicts the least recently used).
    let again = engine.load("first", &allow_guard(0)).unwrap();
    assert_eq!(again.digest(), first.digest());
    let stats = engine.cache_stats();
    assert_eq!((stats.misses, stats.evictions), (4, 2), "{stats:?}");

    // A byte bound evicts as well; a module larger than the bound is returned but not kept.
    let tiny = engine_with(
        test_budget(),
        ShapeLimits::default(),
        CacheLimits {
            max_bytes: 1,
            ..CacheLimits::default()
        },
    );
    let module = tiny.load("x", &allow_guard(0)).unwrap();
    assert_eq!(tiny.cache_stats().cached_modules, 0);
    assert_eq!(
        evaluate_guard(&module, &input(), &run_limits()),
        GuardOutcome::Allowed
    );
}
