//! WP-B-R: independent security review of the guard sandbox (`docs/phase0/sandbox-review.md`).
//!
//! - Tests marked `#[ignore = "WP-B-R finding N: ..."]` assert the property the sandbox **should**
//!   have. They currently **fail**; that failure is the proof of concept. Reproduce with
//!   `cargo nextest run -p adaptive-runtime --test review_sandbox --run-ignored only`.
//!   Once a finding is fixed, remove its `#[ignore]` so the test guards the fix.
//! - Un-ignored tests are attacks the sandbox withstood. They stay in `mise run check`.
//!
//! WAT guests are inline; TypeScript guests come from `mise run guests:build` (`hostile`).
#![allow(
    clippy::expect_used,
    clippy::panic,
    clippy::print_stderr,
    clippy::unwrap_used,
    reason = "integration tests; clippy.toml's allow-*-in-tests only covers #[test] fns"
)]

mod common;
mod timing;

use std::fmt::Write as _;
use std::panic::{AssertUnwindSafe, catch_unwind};
use std::process::Command;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::thread;
use std::time::{Duration, Instant};

use adaptive_runtime::sandbox::{
    CancelToken, EngineConfig, GuardModule, GuardOutcome, Limits, ResultError, RunStats,
    SandboxEngine, UnavailableKind, VerifyError, canonical_envelope, evaluate_guard,
    evaluate_guard_with, evaluate_hook, parse_result,
};
use common::*;
use serde_json::json;
use timing::NOT_HUNG;

/// Longest wall-clock deadline `Limits` accepts; beyond [`NOT_HUNG`], so a test that ends at all
/// was stopped by some other bound.
const NEVER: Duration = Duration::from_secs(60);

/// Production defaults with a generous wall clock, for tests that are not about timeouts.
fn relaxed() -> Limits {
    Limits {
        timeout: Duration::from_secs(5),
        total_timeout: Duration::from_secs(10),
        ..Limits::default()
    }
}

/// Escapes text for a WAT string literal.
fn wat_string(text: &str) -> String {
    text.replace('\\', "\\\\").replace('"', "\\\"")
}

/// A WAT guard that runs `body` and then outputs exactly `output`.
fn wat_output_guard(extra_imports: &str, body: &str, output: &str) -> String {
    format!(
        r#"(module
  {KERNEL_PRELUDE}
  {extra_imports}
  (memory (export "memory") 1)
  (data (i32.const 0) "{data}")
  {KERNEL_HELPERS}
  (func (export "evaluate") (result i32)
    {body}
    (call $out (i32.const 0) (i32.const {len}))
    (i32.const 0)))"#,
        data = wat_string(output),
        len = output.len(),
    )
}

#[track_caller]
fn assert_kind(outcome: &GuardOutcome, kind: UnavailableKind) {
    assert_eq!(outcome.unavailable_kind(), Some(kind), "{outcome:?}");
}

// =============================================================================================
// Finding 1 (high): module verification/compilation has no time or memory bound.
// =============================================================================================

/// One function with `n` i32 locals and `n` small blocks. Each block conditionally branches on one
/// local and then rewrites another, so most locals are live across most join points. Cranelift's
/// SSA construction and register allocation are superlinear in that shape.
fn regalloc_bomb(n: usize) -> Vec<u8> {
    let mut body = String::new();
    for b in 0..n {
        let read = b % n;
        let write = (b * 7 + 3) % n;
        write!(
            body,
            "(block (br_if 0 (local.get {read})) (local.set {write} (i32.add (local.get {read}) (local.get {write}))))"
        )
        .unwrap();
    }
    let mut sum = String::from("(i32.const 0)");
    for local in 0..n {
        sum = format!("(i32.add {sum} (local.get {local}))");
    }
    let wat = format!(
        r#"(module (memory (export "memory") 1)
          (func (export "evaluate") (result i32) (local {locals}) {body} (drop {sum}) (i32.const 0)))"#,
        locals = "i32 ".repeat(n)
    );
    wat::parse_str(wat).unwrap()
}

/// Verifies the reference guard and the bomb (1/20th its size) with production settings; returns
/// how long each took and the bomb's result.
fn verify_reference_and_bomb() -> (Duration, Duration, Result<GuardModule, VerifyError>) {
    let engine = SandboxEngine::new(EngineConfig::default()).unwrap();
    // Baseline: the 2.4 MB QuickJS reference guard.
    let reference = guest_bytes("before-complete");
    let started = Instant::now();
    engine.load_uncached("reference", &reference).unwrap();
    let reference_time = started.elapsed();

    let bomb = regalloc_bomb(5_000);
    assert!(
        bomb.len() * 20 < reference.len(),
        "bomb is {} bytes",
        bomb.len()
    );
    let started = Instant::now();
    let result = engine.load_uncached("bomb", &bomb);
    let bomb_time = started.elapsed();
    eprintln!(
        "reference {} B in {reference_time:?}; bomb {} B in {bomb_time:?} ({:?})",
        reference.len(),
        bomb.len(),
        result.as_ref().map(GuardModule::digest)
    );
    (reference_time, bomb_time, result)
}

/// Fixed by H1a: the shape pre-check rejects this module before compiling, and the budget probe
/// bounds any shape it misses (`tests/compile_budget.rs`). The gate checks that one of those two
/// bounds rejected it (which one fired, not how fast); the timing comparison with the reference
/// guard is the strict twin below.
#[test]
fn review_f1_verification_cost_is_bounded_for_small_modules() {
    let (_, bomb_time, result) = verify_reference_and_bomb();
    assert!(
        matches!(
            result,
            Err(VerifyError::Shape(_) | VerifyError::CompileBudget(_))
        ),
        "the bomb must be rejected by the shape pre-check or the compile budget: {:?}",
        result.as_ref().map(GuardModule::digest)
    );
    assert!(bomb_time < NOT_HUNG, "{bomb_time:?}");
}

#[test]
#[ignore = "strict timing: run on a quiet machine with `mise run test:timing`"]
fn strict_timing_review_f1_bomb_verifies_no_slower_than_the_reference_guard() {
    let (reference_time, bomb_time, _) = verify_reference_and_bomb();
    // A module 1/20th the size of the reference guard is either rejected quickly or compiles no
    // slower than the reference guard.
    assert!(
        bomb_time <= reference_time.max(Duration::from_secs(1)),
        "the bomb took {bomb_time:?} to verify (reference guard: {reference_time:?})"
    );
}

// =============================================================================================
// Finding 3 (medium): guest recursion aborts the host process on a small native stack.
// =============================================================================================

const STACK_CHILD_ENV: &str = "WP_B_R_STACK_CHILD";

/// Deep wasm recursion.
const RECURSE: &str = r#"(module (memory (export "memory") 1)
  (func $r (param i64 i64 i64 i64)
    (call $r (local.get 0) (local.get 1) (local.get 2) (local.get 3)))
  (func (export "evaluate") (result i32)
    (call $r (i64.const 0) (i64.const 0) (i64.const 0) (i64.const 0)) (i32.const 0)))"#;

fn recurse_on_thread(stack_bytes: usize, module: GuardModule, input: Vec<u8>) -> GuardOutcome {
    // H1b: `relaxed()` instead of the 50 ms default. The property is "traps, never aborts"; with
    // the guest on a separately scheduled worker thread, a saturated test machine could turn the
    // 50 ms deadline into a `timeout` and fail the child for the wrong reason.
    thread::Builder::new()
        .stack_size(stack_bytes)
        .spawn(move || evaluate_guard(&module, &input, &relaxed()))
        .unwrap()
        .join()
        .unwrap()
}

#[test]
#[ignore = "helper for review_f3 (only does something in the child process it spawns)"]
fn review_f3_child() {
    let Ok(which) = std::env::var(STACK_CHILD_ENV) else {
        return;
    };
    let (module, input) = if which == "ts" {
        (load("hostile", "hostile"), mode("stack"))
    } else {
        (load_wat("recurse", RECURSE), mode("x"))
    };
    let outcome = recurse_on_thread(512 * 1024, module, input);
    assert_kind(&outcome, UnavailableKind::Trap);
}

#[test]
fn review_f3_guest_recursion_cannot_abort_host_on_small_thread_stack() {
    let mut died = Vec::new();
    for which in ["wat", "ts"] {
        let output = Command::new(std::env::current_exe().unwrap())
            .args(["review_f3_child", "--exact", "--ignored", "--nocapture"])
            .env(STACK_CHILD_ENV, which)
            .output()
            .unwrap();
        if !output.status.success() {
            died.push(format!(
                "{which} guest: host process died with {:?}: {}",
                output.status,
                String::from_utf8_lossy(&output.stderr).trim()
            ));
        }
    }
    assert!(died.is_empty(), "{died:#?}");
}

#[test]
fn review_held_recursion_on_default_2mib_thread_traps_cleanly() {
    // Rust's default spawned-thread stack (2 MiB) leaves room for the 512 KiB wasm stack.
    let outcome = recurse_on_thread(2 * 1024 * 1024, load_wat("recurse", RECURSE), mode("x"));
    assert_kind(&outcome, UnavailableKind::Trap);
    let outcome = recurse_on_thread(2 * 1024 * 1024, load("hostile", "hostile"), mode("stack"));
    assert!(
        matches!(
            outcome.unavailable_kind(),
            Some(UnavailableKind::Trap | UnavailableKind::LimitExceeded)
        ),
        "{outcome:?}"
    );
}

// =============================================================================================
// Finding 4 (medium): one tenant's guards can starve every other tenant (global admission).
// =============================================================================================

/// Tenant A holds as many permits as admission lets it (twice the pool's worth of spinning
/// evaluations, none of which can end on its own), then tenant B's guards must all be served.
/// With one global queue (the finding) A held every permit and B only ever timed out while
/// queued, whatever its deadline; with per-tenant caps B always finds a free worker. B's deadline
/// is generous so that a slow machine cannot fail it; the strict twin below keeps the 50 ms one.
#[test]
fn review_f4_one_tenant_cannot_starve_another_tenants_guards() {
    let permits = 4;
    let engine = SandboxEngine::new(EngineConfig {
        max_concurrent: permits,
        ..EngineConfig::default()
    })
    .unwrap();
    let spin = engine
        .load(
            "tenant-a-feature",
            &wat::parse_str(wat_guard("", "(loop $l (br $l))")).unwrap(),
        )
        .unwrap();
    let quick = engine
        .load(
            "tenant-b-feature",
            &wat::parse_str(wat_guard("", "")).unwrap(),
        )
        .unwrap();
    let flood = Flood::start(
        &spin,
        &quick,
        &envelope("tenant-a", json!({})),
        permits * 2,
        NOT_HUNG,
    );
    let served: Vec<GuardOutcome> = (0..30)
        .map(|_| evaluate_guard(&quick, &envelope("tenant-b", json!({})), &relaxed()))
        .collect();
    flood.stop();
    for outcome in &served {
        assert_eq!(*outcome, GuardOutcome::Allowed, "tenant-b was starved");
    }
}

#[test]
#[ignore = "strict timing: run on a quiet machine with `mise run test:timing`"]
fn strict_timing_review_f4_one_tenant_cannot_starve_another_tenants_guards() {
    let permits = 4;
    let engine = SandboxEngine::new(EngineConfig {
        max_concurrent: permits,
        ..EngineConfig::default()
    })
    .unwrap();
    // Tenant A's feature: spins until fuel (~20 ms) or the 50 ms deadline stops it.
    let spin = engine
        .load(
            "tenant-a-feature",
            &wat::parse_str(wat_guard("", "(loop $l (br $l))")).unwrap(),
        )
        .unwrap();
    let quick = engine
        .load(
            "tenant-b-feature",
            &wat::parse_str(wat_guard("", "")).unwrap(),
        )
        .unwrap();
    let stop = Arc::new(AtomicBool::new(false));
    // Tenant A sends 2x as many concurrent requests as there are permits, back to back.
    let attackers: Vec<_> = (0..permits * 2)
        .map(|_| {
            let spin = spin.clone();
            let stop = Arc::clone(&stop);
            thread::spawn(move || {
                while !stop.load(Ordering::Relaxed) {
                    let _ =
                        evaluate_guard(&spin, &envelope("tenant-a", json!({})), &Limits::default());
                }
            })
        })
        .collect();
    thread::sleep(Duration::from_millis(100));
    // H1b: up to 5 rounds of 30, 200 ms apart; one clean round passes. Starvation by admission is
    // systematic (the review saw 12/30 fail, every round), while a saturated test machine can
    // make a 50 ms deadline miss now and then whatever admission does.
    let mut rounds = Vec::new();
    for _ in 0..5 {
        let failed: Vec<GuardOutcome> = (0..30)
            .map(|_| evaluate_guard(&quick, &envelope("tenant-b", json!({})), &Limits::default()))
            .filter(|outcome| *outcome != GuardOutcome::Allowed)
            .collect();
        let clean = failed.is_empty();
        rounds.push(failed);
        if clean {
            break;
        }
        thread::sleep(Duration::from_millis(200));
    }
    stop.store(true, Ordering::Relaxed);
    for attacker in attackers {
        attacker.join().unwrap();
    }
    assert!(
        rounds.last().is_some_and(Vec::is_empty),
        "tenant-b failures per round of 30: {:?}, e.g. {:?}",
        rounds.iter().map(Vec::len).collect::<Vec<_>>(),
        rounds.first().and_then(|r| r.first())
    );
}

// =============================================================================================
// Finding 6 (low): kernel block metadata is not counted against max_kernel_bytes.
// =============================================================================================

#[cfg(target_os = "linux")]
fn status_kib(field: &str) -> usize {
    std::fs::read_to_string("/proc/self/status")
        .unwrap()
        .lines()
        .find_map(|line| line.strip_prefix(field))
        .and_then(|rest| rest.split_whitespace().next())
        .and_then(|kib| kib.parse().ok())
        .unwrap()
}

#[cfg(target_os = "linux")]
#[test]
fn review_f6_kernel_bookkeeping_is_bounded_by_kernel_limit() {
    let wat = format!(
        r#"(module {KERNEL_PRELUDE}
          (memory (export "memory") 1)
          (func (export "evaluate") (result i32)
            (loop $l (drop (call $alloc (i64.const 1))) (br $l))
            (i32.const 0)))"#
    );
    let module = load_wat("block-flood", &wat);
    // A raised (operator-configured) timeout lets the guest reach the kernel cap; with the 50 ms
    // default it is cut short by the deadline first (~0.1M blocks in a debug build).
    let limits = Limits {
        timeout: Duration::from_secs(10),
        ..Limits::default()
    };
    // H1b: warm up first, so one-time process costs (protocol schema compilation on first use,
    // spawning the host and guest worker threads, Wasmtime's first instantiation) are not
    // attributed to the kernel. Measured at ~7 MB in a debug build, independent of the guest.
    let warm = load_wat("warm-up", &wat_guard("", ""));
    assert_eq!(
        evaluate_guard(&warm, &mode("x"), &limits),
        GuardOutcome::Allowed
    );
    std::fs::write("/proc/self/clear_refs", "5").unwrap(); // reset VmHWM
    let before = status_kib("VmRSS:");
    let (outcome, stats) =
        evaluate_guard_with(&module, &mode("x"), &limits, &CancelToken::new(), None);
    let growth = status_kib("VmHWM:").saturating_sub(before) * 1024;
    eprintln!(
        "kernel cap {} B, peak host RSS growth {growth} B",
        limits.max_kernel_bytes
    );
    assert_kind(&outcome, UnavailableKind::LimitExceeded);
    assert_eq!(stats.kernel_bytes, limits.max_kernel_bytes);
    assert!(
        growth <= 4 * limits.max_kernel_bytes,
        "kernel cap {} B, peak host RSS growth {growth} B, fuel {:?}",
        limits.max_kernel_bytes,
        stats.fuel_consumed
    );
}

// =============================================================================================
// Finding 7 (low): fuel barely meters host calls, so wall clock is the only CPU bound there.
// =============================================================================================

/// Fuel rate floor: limits.rs calibrates `DEFAULT_FUEL` (500M) as ~20 ms of guest CPU, i.e. ~25M
/// fuel/ms. Any guest must burn at least 1/10th of that rate, so the fuel budget bounds its CPU
/// time to ~10x the calibrated 20 ms.
const FUEL_PER_MS_FLOOR: f64 = 2_500_000.0;

/// N `input_length` calls (the cheapest kernel function), then allow.
/// H1b: the PoC asserted `Allowed` for 1M calls, which only holds while a host call costs
/// < ~490 fuel. Host calls now cost 1,000 fuel, so 1M calls exhaust the 500M budget; that is the
/// fix working (the deterministic bound fires, not the wall clock), not a failure. 100k calls
/// still fit and must be allowed. Both must meet the fuel-rate floor.
///
/// `measure` runs one evaluation and returns how much time it cost; the floor must hold in one of
/// `attempts` runs. Outcome and fuel are deterministic and checked on every run.
fn host_call_loops_meet_the_fuel_floor(
    attempts: usize,
    measure: impl Fn(&GuardModule, &Limits) -> (GuardOutcome, RunStats, Duration),
) {
    // The wall clock is beyond NOT_HUNG, so only fuel can stop the 1M loop in time.
    let limits = Limits {
        timeout: NEVER,
        total_timeout: NEVER,
        ..relaxed()
    };
    for (calls, exhausts) in [(100_000, false), (1_000_000, true)] {
        let wat = wat_guard(
            r#"(import "extism:host/env" "input_length" (func $input_length (result i64)))"#,
            &format!(
                r"(local $i i32)
                  (loop $l
                    (drop (call $input_length))
                    (local.set $i (i32.add (local.get $i) (i32.const 1)))
                    (br_if $l (i32.lt_u (local.get $i) (i32.const {calls}))))"
            ),
        );
        let module = load_wat("host-call-loop", &wat);
        let mut runs = Vec::new();
        for _ in 0..attempts {
            let (outcome, stats, spent) = measure(&module, &limits);
            let fuel = stats.fuel_consumed.unwrap();
            if exhausts {
                assert_kind(&outcome, UnavailableKind::Timeout);
                assert_eq!(
                    Some(fuel),
                    limits.fuel,
                    "stopped by fuel, not the wall clock"
                );
            } else {
                assert_eq!(outcome, GuardOutcome::Allowed);
            }
            eprintln!(
                "{calls} host calls: {fuel} fuel in {spent:?} ({:.1}M fuel/ms; wall {:?})",
                fuel as f64 / spent.as_secs_f64() / 1e9,
                stats.elapsed
            );
            runs.push((spent, fuel));
            if fuel as f64 >= spent.as_secs_f64() * 1000.0 * FUEL_PER_MS_FLOOR {
                break;
            }
        }
        let (spent, fuel) = *runs.last().unwrap();
        assert!(
            fuel as f64 >= spent.as_secs_f64() * 1000.0 * FUEL_PER_MS_FLOOR,
            "{calls} calls: {runs:?} (time, fuel) per attempt; {:.2}% of the default budget",
            fuel as f64 / 5_000_000.0
        );
    }
}

/// The gate measures the guest's cost in process CPU time: a saturated machine stretches wall
/// time but not the CPU time the guest consumes. (The unfixed sandbox missed the floor by ~50x.)
/// A few attempts absorb CPU-time noise such as cache contention; no sleeps.
#[cfg(unix)]
#[test]
fn review_f7_fuel_is_a_faithful_cpu_bound_for_host_call_loops() {
    // Process CPU time counts every thread: pay the one-time costs (worker threads, the
    // protocol schemas' first compile) before measuring.
    let warm = load_wat("warm-up", &wat_guard("", ""));
    assert_eq!(
        evaluate_guard(&warm, &mode("x"), &relaxed()),
        GuardOutcome::Allowed
    );
    host_call_loops_meet_the_fuel_floor(3, |module, limits| {
        let before = timing::process_cpu_time();
        let (outcome, stats) =
            evaluate_guard_with(module, &mode("x"), limits, &CancelToken::new(), None);
        let cpu = timing::process_cpu_time().saturating_sub(before);
        (outcome, stats, cpu)
    });
}

/// The original wall-clock form: the floor holds per wall-clock millisecond (one of 10 attempts
/// 100 ms apart) on a quiet machine.
#[test]
#[ignore = "strict timing: run on a quiet machine with `mise run test:timing`"]
fn strict_timing_review_f7_fuel_rate_per_wall_clock_ms() {
    let first = std::cell::Cell::new(true);
    host_call_loops_meet_the_fuel_floor(10, |module, limits| {
        if !first.replace(false) {
            thread::sleep(Duration::from_millis(100));
        }
        let (outcome, stats) =
            evaluate_guard_with(module, &mode("x"), limits, &CancelToken::new(), None);
        let wall = stats.elapsed;
        (outcome, stats, wall)
    });
}

// =============================================================================================
// Info findings.
// =============================================================================================

#[test]
fn review_f9_hook_order_is_independent_of_input_order_for_equal_feature_ids() {
    let first = load_wat(
        "dup",
        &wat_output_guard("", "", r#"{"allowed":false,"reasonCode":"first"}"#),
    );
    let second = load_wat(
        "dup",
        &wat_output_guard("", "", r#"{"allowed":false,"reasonCode":"second"}"#),
    );
    let input = mode("x");
    let cancel = CancelToken::new();
    let a = evaluate_hook(
        &[first.clone(), second.clone()],
        &input,
        &relaxed(),
        &cancel,
    );
    let b = evaluate_hook(&[second, first], &input, &relaxed(), &cancel);
    assert_eq!(a, b);
}

#[test]
fn review_f10_out_of_range_limits_do_not_panic() {
    let module = load_wat("allow", &wat_guard("", ""));
    let limits = Limits {
        timeout: Duration::MAX,
        ..Limits::default()
    };
    let result = catch_unwind(AssertUnwindSafe(|| {
        evaluate_guard(&module, &mode("x"), &limits)
    }));
    assert!(
        result.is_ok(),
        "evaluate_guard panicked on Limits::timeout = Duration::MAX"
    );
    // H1b: rejected as a call-level limit_exceeded before anything runs.
    assert_kind(&result.unwrap(), UnavailableKind::LimitExceeded);
}

#[test]
fn review_f11_guest_error_is_never_dropped() {
    let wat = wat_guard(
        r#"(import "extism:host/env" "error_set" (func $error_set (param i64)))"#,
        "(call $error_set (i64.const 0x7fffffff))",
    );
    let outcome = evaluate_guard(&load_wat("error-dropped", &wat), &mode("x"), &relaxed());
    assert_kind(&outcome, UnavailableKind::Trap);
}

// =============================================================================================
// Properties that held.
// =============================================================================================

/// Hostile kernel/WASI ABI arguments: every case ends in a typed outcome, never a host panic.
#[test]
fn review_held_kernel_abi_pointer_arithmetic_is_checked() {
    let imports = r#"
      (import "extism:host/env" "load_u8" (func $load_u8 (param i64) (result i32)))
      (import "extism:host/env" "load_u64" (func $load_u64 (param i64) (result i64)))
      (import "extism:host/env" "store_u64" (func $store_u64 (param i64 i64)))
      (import "extism:host/env" "free" (func $free (param i64)))
      (import "extism:host/env" "length" (func $length (param i64) (result i64)))
      (import "extism:host/env" "input_load_u64" (func $input_load_u64 (param i64) (result i64)))
      (import "wasi_snapshot_preview1" "fd_write" (func $fd_write (param i32 i32 i32 i32) (result i32)))
      (import "wasi_snapshot_preview1" "environ_sizes_get" (func $env_sizes (param i32 i32) (result i32)))"#;
    let trap = Some(UnavailableKind::Trap);
    let cases: &[(&str, Option<UnavailableKind>)] = &[
        // Arena reads/writes outside any allocation.
        ("(drop (call $load_u8 (i64.const -1)))", trap),
        ("(drop (call $load_u8 (i64.const 0)))", trap),
        (
            "(drop (call $load_u64 (i64.const 0x7fffffffffffffff)))",
            trap,
        ),
        (
            "(drop (call $load_u64 (i64.add (call $alloc (i64.const 8)) (i64.const 1))))",
            trap,
        ),
        (
            "(call $store_u64 (i64.add (call $alloc (i64.const 8)) (i64.const 1)) (i64.const 0))",
            trap,
        ),
        ("(call $store_u64 (i64.const -8) (i64.const 0))", trap),
        // Output offset/length overflow and wrap-around.
        ("(call $output_set (i64.const -1) (i64.const 1))", trap),
        (
            "(call $output_set (call $alloc (i64.const 8)) (i64.const -1))",
            Some(UnavailableKind::InvalidOutput),
        ),
        (
            "(call $output_set (i64.const 0x7fffffffffffffff) (i64.const 16))",
            trap,
        ),
        // Huge or negative allocation sizes.
        (
            "(drop (call $alloc (i64.const -1)))",
            Some(UnavailableKind::LimitExceeded),
        ),
        (
            "(drop (call $alloc (i64.const 0x7fffffffffffffff)))",
            Some(UnavailableKind::LimitExceeded),
        ),
        // Benign by design (Extism semantics): out-of-range input reads return 0, unknown frees
        // and lengths are no-ops, then the guard allows.
        (
            "(drop (call $input_load_u64 (i64.const -1))) (call $free (i64.const -1)) (drop (call $length (i64.const -1)))",
            None,
        ),
        // WASI with out-of-bounds pointers returns errno, the guest carries on.
        (
            "(drop (call $fd_write (i32.const 1) (i32.const 65530) (i32.const 1024) (i32.const -4)))",
            None,
        ),
        (
            "(drop (call $env_sizes (i32.const -1) (i32.const 65536)))",
            None,
        ),
    ];
    for (body, expected) in cases {
        let module = load_wat("abi", &wat_guard(imports, body));
        let outcome = evaluate_guard(&module, &mode("x"), &relaxed());
        match expected {
            Some(kind) => assert_eq!(
                outcome.unavailable_kind(),
                Some(*kind),
                "{body}: {outcome:?}"
            ),
            None => assert_eq!(outcome, GuardOutcome::Allowed, "{body}"),
        }
    }
}

/// NaN payloads are canonicalized, so float results are bit-identical across hosts.
#[test]
fn review_held_nan_bits_are_canonical() {
    let body = r"
      (if (i64.ne
            (i64.reinterpret_f64
              (f64.add (f64.reinterpret_i64 (i64.const 0x7ff4000000000001)) (f64.const 1)))
            (i64.const 0x7ff8000000000000))
        (then unreachable))
      (if (i32.ne
            (i32.reinterpret_f32
              (f32.mul (f32.reinterpret_i32 (i32.const 0x7fa00001)) (f32.const 2)))
            (i32.const 0x7fc00000))
        (then unreachable))
      (if (i64.ne
            (i64.reinterpret_f64 (f64.sqrt (f64.const -1)))
            (i64.const 0x7ff8000000000000))
        (then unreachable))";
    let outcome = evaluate_guard(
        &load_wat("nan", &wat_guard("", body)),
        &mode("x"),
        &relaxed(),
    );
    assert_eq!(outcome, GuardOutcome::Allowed);
}

/// Tables are capped, `table.grow` is unavailable, and allowed names cannot be imported as
/// non-functions.
#[test]
fn review_held_tables_and_non_function_imports() {
    let big_table = r#"(module (memory (export "memory") 1) (table 100001 funcref)
      (func (export "evaluate") (result i32) (i32.const 0)))"#;
    let outcome = evaluate_guard(&load_wat("big-table", big_table), &mode("x"), &relaxed());
    assert_kind(&outcome, UnavailableKind::LimitExceeded);

    let grow = r#"(module (memory (export "memory") 1) (table 1 funcref)
      (func (export "evaluate") (result i32) (drop (table.grow (ref.null func) (i32.const 1))) (i32.const 0)))"#;
    let non_function = [
        r#"(module (import "extism:host/env" "alloc" (memory 1)) (memory (export "memory") 1)
             (func (export "evaluate") (result i32) (i32.const 0)))"#,
        r#"(module (import "extism:host/env" "alloc" (global i64)) (memory (export "memory") 1)
             (func (export "evaluate") (result i32) (i32.const 0)))"#,
        r#"(module (import "extism:host/env" "alloc" (table 1 funcref)) (memory (export "memory") 1)
             (func (export "evaluate") (result i32) (i32.const 0)))"#,
    ];
    for wat in std::iter::once(grow).chain(non_function) {
        let bytes = wat::parse_str(wat).unwrap();
        let err = engine().load("bad", &bytes).unwrap_err();
        assert!(
            matches!(
                err,
                VerifyError::Compile(_) | VerifyError::ForbiddenImport { .. }
            ),
            "{wat}: {err:?}"
        );
    }
}

/// Bulk memory instructions are charged fuel per byte, so one instruction cannot do unmetered
/// work.
#[test]
fn review_held_bulk_memory_is_fuel_metered() {
    let body = r"
      (drop (memory.grow (i32.const 511)))
      (loop $l
        (memory.fill (i32.const 65536) (i32.const 7) (i32.const 16000000))
        (memory.copy (i32.const 65536) (i32.const 16777216) (i32.const 16000000))
        (br $l))";
    // The wall clock is beyond NOT_HUNG: the whole fuel budget consumed, in time, is the proof
    // (an unmetered fill/copy loop would spin until the deadline with fuel left).
    let limits = Limits {
        timeout: NEVER,
        total_timeout: NEVER,
        ..Limits::default()
    };
    let started = Instant::now();
    let (outcome, stats) = evaluate_guard_with(
        &load_wat("bulk", &wat_guard("", body)),
        &mode("x"),
        &limits,
        &CancelToken::new(),
        None,
    );
    assert_kind(&outcome, UnavailableKind::Timeout);
    assert!(detail_of(&outcome).contains("fuel"), "{outcome:?}");
    assert_eq!(stats.fuel_consumed, limits.fuel, "{outcome:?}");
    assert!(started.elapsed() < NOT_HUNG, "{:?}", started.elapsed());
}

fn detail_of(outcome: &GuardOutcome) -> &str {
    match outcome {
        GuardOutcome::Unavailable(u) => &u.detail,
        other => panic!("expected unavailable, got {other:?}"),
    }
}

/// The start function runs under the same limits and capability denials as `evaluate`, and
/// cannot pre-set an output that survives a failing `evaluate`.
#[test]
fn review_held_start_function_cannot_bypass_checks() {
    let clock = r#"(import "wasi_snapshot_preview1" "clock_time_get" (func $clock (param i32 i64 i32) (result i32)))"#;
    let cases = [
        // Start sets a valid "allowed" output, then evaluate traps.
        (
            format!(
                r#"(module {KERNEL_PRELUDE} (memory (export "memory") 1)
                  (data (i32.const 0) "{{\"allowed\":true}}") {KERNEL_HELPERS}
                  (func $start (call $out (i32.const 0) (i32.const 16))) (start $start)
                  (func (export "evaluate") (result i32) unreachable))"#
            ),
            UnavailableKind::Trap,
        ),
        // Start sets a valid "allowed" output, then evaluate returns a non-zero rc.
        (
            format!(
                r#"(module {KERNEL_PRELUDE} (memory (export "memory") 1)
                  (data (i32.const 0) "{{\"allowed\":true}}") {KERNEL_HELPERS}
                  (func $start (call $out (i32.const 0) (i32.const 16))) (start $start)
                  (func (export "evaluate") (result i32) (i32.const 1)))"#
            ),
            UnavailableKind::Trap,
        ),
        // Start touches the clock.
        (
            format!(
                r#"(module {clock} (memory (export "memory") 1)
                  (func $start (drop (call $clock (i32.const 0) (i64.const 0) (i32.const 0)))) (start $start)
                  (func (export "evaluate") (result i32) (i32.const 0)))"#
            ),
            UnavailableKind::Trap,
        ),
        // Start grows memory past the limit.
        (
            r#"(module (memory (export "memory") 1)
                (func $start (drop (memory.grow (i32.const 1024)))) (start $start)
                (func (export "evaluate") (result i32) (i32.const 0)))"#
                .to_owned(),
            UnavailableKind::LimitExceeded,
        ),
    ];
    for (wat, kind) in cases {
        let outcome = evaluate_guard(&load_wat("start", &wat), &mode("x"), &relaxed());
        assert_eq!(outcome.unavailable_kind(), Some(kind), "{wat}: {outcome:?}");
    }
}

/// Envelope edge cases are rejected before the guest runs, or canonicalized to what was
/// validated.
#[test]
fn review_held_envelope_edge_cases() {
    let module = load_wat("allow", &wat_guard("", ""));
    let base = String::from_utf8(envelope("tenant-a", json!(null))).unwrap();
    let with_input = |input: &str| base.replace("\"input\":null", &format!("\"input\":{input}"));
    // (bytes, expected kind). Since WP-B2 the protocol's pre-parse depth limit (32) stops deep
    // nesting before parsing, so it is `input_too_large`; everything else is `invalid_input`.
    let mut rejected: Vec<(Vec<u8>, UnavailableKind)> = [
        // Lone surrogates (JavaScript's JSON.parse would accept them).
        with_input(r#"{"v":"\ud800"}"#),
        with_input(r#"{"v":"\udc00\ud800"}"#),
        // Out-of-range number.
        with_input(r#"{"v":1e400}"#),
    ]
    .map(|s| (s.into_bytes(), UnavailableKind::InvalidInput))
    .into();
    rejected.push((
        with_input(&format!("{}1{}", "[".repeat(130), "]".repeat(130))).into_bytes(),
        UnavailableKind::InputTooLarge,
    ));
    // Invalid UTF-8 inside a string.
    let mut invalid_utf8 = with_input(r#""~""#).into_bytes();
    let at = invalid_utf8.iter().position(|b| *b == b'~').unwrap();
    invalid_utf8[at] = 0xff;
    rejected.push((invalid_utf8, UnavailableKind::InvalidInput));
    for (bytes, kind) in &rejected {
        let (outcome, stats) =
            evaluate_guard_with(&module, bytes, &relaxed(), &CancelToken::new(), None);
        assert_kind(&outcome, *kind);
        assert_eq!(
            stats.elapsed,
            Duration::ZERO,
            "guest must not run: {}",
            String::from_utf8_lossy(bytes)
        );
    }

    // Canonicalization can expand numbers (RFC 8785 writes 9e15 as 9000000000000000); the
    // expanded form is re-checked against the input limit.
    // (`input` must be an object since WP-B2, so the numbers sit in a field.)
    let expand = with_input(&format!(r#"{{"v":[{}]}}"#, vec!["9e15"; 5_000].join(",")));
    assert!(expand.len() < relaxed().max_input_bytes);
    let (outcome, stats) = evaluate_guard_with(
        &module,
        expand.as_bytes(),
        &relaxed(),
        &CancelToken::new(),
        None,
    );
    assert_kind(&outcome, UnavailableKind::InputTooLarge);
    assert_eq!(stats.elapsed, Duration::ZERO);

    // Duplicate keys inside `input` are rejected at the protocol parse stage (finding 15), so
    // the envelope is `invalid_input` and the guest never runs.
    let duplicate = with_input(r#"{"a":1,"a":2}"#);
    assert!(canonical_envelope(duplicate.as_bytes(), 65_536).is_err());
    let (outcome, stats) = evaluate_guard_with(
        &module,
        duplicate.as_bytes(),
        &relaxed(),
        &CancelToken::new(),
        None,
    );
    assert_kind(&outcome, UnavailableKind::InvalidInput);
    assert_eq!(stats.elapsed, Duration::ZERO);
}

/// Duplicate member names in guest output must be rejected. The spike's own parser rejected them;
/// WP-B2 made them last-wins by switching to `adaptive-protocol`, whose parse stage rejects them
/// in both languages since H3.
#[test]
fn review_f15_duplicate_keys_in_guest_output_are_rejected() {
    for bytes in [
        br#"{"allowed":true,"allowed":true}"#.as_slice(),
        br#"{"allowed":true,"allowed":false}"#.as_slice(),
    ] {
        assert!(
            matches!(parse_result(bytes, 16 * 1024), Err(ResultError::Invalid(_))),
            "{}",
            String::from_utf8_lossy(bytes)
        );
    }
    // Duplicate top-level and context keys in the envelope (e.g. two `tenantId`s) must be
    // `invalid_input` before the guest runs, not silently resolved last-wins.
    let module = load_wat("allow", &wat_guard("", ""));
    let base = String::from_utf8(envelope("tenant-a", json!({}))).unwrap();
    for bytes in [
        base.replacen("\"protocol\":1", "\"protocol\":1,\"protocol\":1", 1),
        base.replacen("\"tenantId\"", "\"tenantId\":\"tenant-b\",\"tenantId\"", 1),
    ] {
        let outcome = evaluate_guard(&module, bytes.as_bytes(), &relaxed());
        assert_kind(&outcome, UnavailableKind::InvalidInput);
    }
}

/// Guest output edge cases.
#[test]
fn review_held_result_edge_cases() {
    let limit = 16 * 1024;
    let malformed: &[&[u8]] = &[
        br#"{"allowed":true,"message":"\ud800"}"#,
        br#"{"allowed":true} x"#,
        b"\xef\xbb\xbf{\"allowed\":true}",
        br#"{"allowed":true,"Allowed":false}"#,
        br#"{"allowed":1}"#,
        br#"{"allowed":true,"message":null}"#,
        b"{\"allowed\":true,\"message\":\"\xff\"}",
        br#"[true]"#,
        br#""allowed""#,
        b"",
    ];
    for bytes in malformed {
        assert!(
            matches!(parse_result(bytes, limit), Err(ResultError::Invalid(_))),
            "{}",
            String::from_utf8_lossy(bytes)
        );
    }
    // Exactly 16 KiB is accepted end to end; the kernel rejects 16 KiB + 1 (sandbox_matrix).
    let output = format!(r#"{{"allowed":true{}}}"#, " ".repeat(limit - 16));
    assert_eq!(output.len(), limit);
    let outcome = evaluate_guard(
        &load_wat("exact-16k", &wat_output_guard("", "", &output)),
        &mode("x"),
        &relaxed(),
    );
    assert_eq!(outcome, GuardOutcome::Allowed);
}

/// Many distinct guards evaluated concurrently from many threads: every deny reason is
/// attributed to the guard that produced it.
#[test]
fn review_held_concurrent_hooks_never_misattribute_reasons() {
    let guards: Vec<GuardModule> = (0..8)
        .map(|i| {
            load_wat(
                &format!("feature-{i}"),
                &wat_output_guard(
                    "",
                    "",
                    &format!(r#"{{"allowed":false,"reasonCode":"code-{i}"}}"#),
                ),
            )
        })
        .collect();
    let guards = Arc::new(guards);
    let workers: Vec<_> = (0..16)
        .map(|t| {
            let guards = Arc::clone(&guards);
            thread::spawn(move || {
                for round in 0..20 {
                    // A different rotation per thread and round.
                    let mut subset: Vec<GuardModule> = guards.iter().cloned().collect();
                    subset.rotate_left((t + round) % 8);
                    subset.truncate(1 + (t * 3 + round) % 8);
                    let outcome = evaluate_hook(
                        &subset,
                        &envelope(&format!("tenant-{t}"), json!({ "round": round })),
                        &relaxed(),
                        &CancelToken::new(),
                    );
                    let GuardOutcome::Denied { reasons } = outcome else {
                        panic!("{outcome:?}");
                    };
                    let mut expected: Vec<String> =
                        subset.iter().map(|g| g.feature().to_owned()).collect();
                    expected.sort();
                    expected.truncate(relaxed().max_reasons);
                    let got: Vec<String> = reasons.iter().map(|r| r.feature.clone()).collect();
                    assert_eq!(got, expected);
                    for reason in &reasons {
                        let id = reason.feature.trim_start_matches("feature-");
                        assert_eq!(reason.reason_code.as_deref(), Some(&*format!("code-{id}")));
                    }
                }
            })
        })
        .collect();
    for worker in workers {
        worker.join().unwrap();
    }
}
