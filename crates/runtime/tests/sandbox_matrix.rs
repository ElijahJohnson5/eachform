//! Sandbox test matrix (WP-B, spec §5.3/§15). One test per case; results are recorded in
//! `docs/phase0/sandbox.md`.
//!
//! TypeScript guests (compiled by `mise run guests:build` into `target/guests/`):
//! - `before-complete`: the installation-compliance reference guard.
//! - `allow-all`, `deny-all`: trivial `defineGuard` guards for multi-guard tests.
//! - `hostile`: raw Extism JS guest; `input.mode` selects an attack.
//!
//! WAT guests are inline below, for what TypeScript cannot express (tight loops without calls,
//! raw `memory.grow`, direct WASI/kernel calls, forbidden imports, disabled wasm features).
#![allow(
    clippy::expect_used,
    clippy::panic,
    reason = "integration tests; clippy.toml's allow-*-in-tests only covers #[test] fns"
)]

mod common;

use std::sync::Arc;
use std::thread;
use std::time::{Duration, Instant};

use adaptive_protocol::{Document, validate_value};
use adaptive_runtime::sandbox::{
    CancelToken, EngineConfig, GuardOutcome, Limits, SandboxEngine, UnavailableKind, VerifyError,
    evaluate_guard, evaluate_guard_with, evaluate_hook,
};
use common::*;
use serde_json::json;

const REFERENCE: &str = "installation-compliance";

fn reference() -> adaptive_runtime::sandbox::GuardModule {
    load(REFERENCE, "before-complete")
}

fn hostile() -> adaptive_runtime::sandbox::GuardModule {
    load("hostile", "hostile")
}

/// Production defaults, except a 2 s wall-clock deadline: tests that are not about wall-clock
/// timeouts must not flake when other jobs saturate the CPUs (fuel still bounds the work).
/// Timeout tests use `Limits::default()` (50 ms) explicitly.
fn limits() -> Limits {
    Limits {
        timeout: Duration::from_secs(2),
        total_timeout: Duration::from_secs(4),
        ..Limits::default()
    }
}

/// Upper bound for "terminated promptly": generous because the bench machine is shared.
const PROMPT: Duration = Duration::from_millis(1_000);

#[track_caller]
fn assert_unavailable(outcome: &GuardOutcome, kind: UnavailableKind) {
    match outcome {
        GuardOutcome::Unavailable(u) if u.unavailability.kind == kind => {}
        other => panic!("expected unavailable {kind:?}, got {other:?}"),
    }
}

#[track_caller]
fn detail(outcome: &GuardOutcome) -> &str {
    match outcome {
        GuardOutcome::Unavailable(u) => &u.detail,
        other => panic!("expected unavailable, got {other:?}"),
    }
}

/// Runs a hostile mode and returns the raw guest output (bypassing contract parsing), so probes
/// can report what they observed.
fn probe(mode_name: &str) -> Result<String, (UnavailableKind, String)> {
    let module = hostile();
    let (result, _) = module.run(
        &mode(mode_name),
        &limits(),
        Instant::now() + limits().timeout,
        &CancelToken::new(),
    );
    match result {
        Ok(bytes) => {
            let value: serde_json::Value =
                serde_json::from_slice(&bytes).expect("probe output is json");
            Ok(value
                .get("message")
                .and_then(|m| m.as_str())
                .unwrap_or_default()
                .to_owned())
        }
        Err(failure) => Err((failure.kind, failure.detail)),
    }
}

// --- allow / deny (reference rule, boundary fixtures) -----------------------------------------

#[test]
fn allow_boundary_500000_without_evidence() {
    let outcome = evaluate_guard(
        &reference(),
        &envelope("tenant-a", job("commercial", 500_000, 0, false, None)),
        &limits(),
    );
    assert_eq!(outcome, GuardOutcome::Allowed);
}

#[test]
fn allow_standard_and_fully_evidenced_commercial() {
    let module = reference();
    for input in [
        job("standard", 10_000_000, 0, false, None),
        job("commercial", 500_001, 3, true, Some(true)),
        job("commercial", 0, 0, false, None),
    ] {
        assert_eq!(
            evaluate_guard(&module, &envelope("tenant-a", input), &limits()),
            GuardOutcome::Allowed
        );
    }
}

#[test]
fn deny_boundary_500001_without_evidence() {
    let outcome = evaluate_guard(
        &reference(),
        &envelope("tenant-a", job("commercial", 500_001, 0, false, None)),
        &limits(),
    );
    let GuardOutcome::Denied { reasons } = outcome else {
        panic!("expected deny, got {outcome:?}")
    };
    assert_eq!(reasons.len(), 1);
    assert_eq!(reasons[0].feature, REFERENCE);
    assert_eq!(
        reasons[0].reason_code.as_deref(),
        Some("compliance.photos_missing")
    );
}

#[test]
fn deny_reports_first_failing_requirement() {
    let module = reference();
    let cases = [
        (
            job("commercial", 500_001, 2, true, Some(true)),
            "compliance.photos_missing",
        ),
        (
            job("commercial", 500_001, 3, false, Some(true)),
            "compliance.checklist_incomplete",
        ),
        (
            job("commercial", 500_001, 3, true, None),
            "compliance.supervisor_approval_missing",
        ),
        (
            job("commercial", 500_001, 3, true, Some(false)),
            "compliance.supervisor_approval_missing",
        ),
    ];
    for (input, code) in cases {
        match evaluate_guard(&module, &envelope("tenant-a", input), &limits()) {
            GuardOutcome::Denied { reasons } => {
                assert_eq!(reasons[0].reason_code.as_deref(), Some(code))
            }
            other => panic!("expected {code}, got {other:?}"),
        }
    }
}

// --- invalid input / output -------------------------------------------------------------------

#[test]
fn invalid_envelope_rejected_before_execution() {
    let module = hostile();
    let mut unknown_field: serde_json::Value = serde_json::from_slice(&mode("loop")).unwrap();
    unknown_field["extra"] = json!(true);
    let mut wrong_protocol: serde_json::Value = serde_json::from_slice(&mode("loop")).unwrap();
    wrong_protocol["protocol"] = json!(2);
    let mut bad_trace: serde_json::Value = serde_json::from_slice(&mode("loop")).unwrap();
    bad_trace["context"]["traceId"] = json!("4BF92F3577B34DA6A3CE929D0E0E4736");
    let mut as_array: serde_json::Value = serde_json::from_slice(&mode("loop")).unwrap();
    // serde would accept a struct written as an array; canonicalization hides it from the guest,
    // and a non-object context is still rejected here.
    as_array["context"] = json!(["app", "development", "tenant-a", { "id": "u", "roles": [] }]);
    // Rules that come from the protocol schema rather than the spike's hand-written checks.
    let mut bad_hook: serde_json::Value = serde_json::from_slice(&mode("loop")).unwrap();
    bad_hook["hook"] = json!("Job.beforeComplete");
    let mut input_array: serde_json::Value = serde_json::from_slice(&mode("loop")).unwrap();
    input_array["input"] = json!(["loop"]);
    let mut duplicate_role: serde_json::Value = serde_json::from_slice(&mode("loop")).unwrap();
    duplicate_role["context"]["actor"]["roles"] = json!(["technician", "technician"]);
    for bytes in [
        serde_json::to_vec(&unknown_field).unwrap(),
        serde_json::to_vec(&wrong_protocol).unwrap(),
        serde_json::to_vec(&bad_trace).unwrap(),
        serde_json::to_vec(&as_array).unwrap(),
        serde_json::to_vec(&bad_hook).unwrap(),
        serde_json::to_vec(&input_array).unwrap(),
        serde_json::to_vec(&duplicate_role).unwrap(),
        b"not json".to_vec(),
        b"\xef\xbb\xbf{}".to_vec(),
        br#"{"protocol":1}"#.to_vec(),
    ] {
        let (outcome, stats) =
            evaluate_guard_with(&module, &bytes, &limits(), &CancelToken::new(), None);
        assert_unavailable(&outcome, UnavailableKind::InvalidInput);
        assert_eq!(stats.elapsed, Duration::ZERO, "guest must not run");
        // A bad envelope is the caller's fault, not a guard's: call-level, no feature.
        let GuardOutcome::Unavailable(u) = &outcome else {
            unreachable!()
        };
        assert_eq!(u.unavailability.feature, None);
    }
}

#[test]
fn envelope_too_deep_rejected_before_execution() {
    // Protocol limit: depth 32, checked on the raw bytes before parsing.
    let nested = |depth: usize| {
        let mut value = json!(0);
        for _ in 0..depth {
            value = json!([value]);
        }
        envelope("tenant-a", json!({ "mode": "allow", "nested": value }))
    };
    let module = hostile();
    // Envelope object + input object = 2 levels before the arrays.
    assert_eq!(
        evaluate_guard(&module, &nested(30), &limits()),
        GuardOutcome::Allowed
    );
    let (outcome, stats) =
        evaluate_guard_with(&module, &nested(31), &limits(), &CancelToken::new(), None);
    assert_unavailable(&outcome, UnavailableKind::InputTooLarge);
    assert_eq!(stats.elapsed, Duration::ZERO, "guest must not run");
}

#[test]
fn invalid_output_is_rejected() {
    let module = hostile();
    for name in [
        "extra-field",
        "bad-reason",
        "non-json",
        "allowed-string",
        "long-message",
        "no-output",
    ] {
        let outcome = evaluate_guard(&module, &mode(name), &limits());
        assert_unavailable(&outcome, UnavailableKind::InvalidOutput);
    }
}

#[test]
fn oversize_output_rejected_from_typescript() {
    let outcome = evaluate_guard(&hostile(), &mode("big-output"), &limits());
    assert_unavailable(&outcome, UnavailableKind::InvalidOutput);
    assert!(detail(&outcome).contains("exceeds limit"), "{outcome:?}");
}

#[test]
fn oversize_output_rejected_at_output_set() {
    // Sets an output of exactly limit+1 bytes; the kernel traps before the host reads it.
    let limit = limits().max_output_bytes;
    let wat = format!(
        r#"(module {KERNEL_PRELUDE}
          (memory (export "memory") 1)
          (func (export "evaluate") (result i32)
            (call $output_set (call $alloc (i64.const {n})) (i64.const {n}))
            (i32.const 0)))"#,
        n = limit + 1
    );
    let outcome = evaluate_guard(&load_wat("big-output", &wat), &mode("x"), &limits());
    assert_unavailable(&outcome, UnavailableKind::InvalidOutput);
}

#[test]
fn oversize_input_rejected_before_execution() {
    let module = hostile();
    let max = limits().max_input_bytes;
    // Pad the envelope to exactly the limit (accepted) and limit + 1 (rejected).
    let sized = |target: usize| {
        let base = envelope("tenant-a", json!({ "mode": "allow", "pad": "" }));
        let pad = "p".repeat(target - base.len());
        envelope("tenant-a", json!({ "mode": "allow", "pad": pad }))
    };
    let at_limit = sized(max);
    assert_eq!(at_limit.len(), max);
    assert_eq!(
        evaluate_guard(&module, &at_limit, &limits()),
        GuardOutcome::Allowed
    );

    let over = sized(max + 1);
    assert_eq!(over.len(), max + 1);
    let started = Instant::now();
    let (outcome, stats) =
        evaluate_guard_with(&module, &over, &limits(), &CancelToken::new(), None);
    assert_unavailable(&outcome, UnavailableKind::InputTooLarge);
    assert_eq!(stats.elapsed, Duration::ZERO, "guest must not run");
    assert!(started.elapsed() < Duration::from_millis(50));
}

// --- traps ------------------------------------------------------------------------------------

#[test]
fn trap_guest_exception() {
    let outcome = evaluate_guard(&hostile(), &mode("throw"), &limits());
    assert_unavailable(&outcome, UnavailableKind::Trap);
    assert!(
        detail(&outcome).contains("guest threw on purpose"),
        "{outcome:?}"
    );
}

#[test]
fn trap_unreachable() {
    let outcome = evaluate_guard(
        &load_wat("unreachable", &wat_guard("", "unreachable")),
        &mode("x"),
        &limits(),
    );
    assert_unavailable(&outcome, UnavailableKind::Trap);
}

#[test]
fn trap_stack_overflow() {
    // QuickJS detects deep recursion itself (RangeError) or Wasmtime hits max_wasm_stack; either
    // way the guard is unavailable, never allowed.
    let outcome = evaluate_guard(&hostile(), &mode("stack"), &limits());
    assert!(
        matches!(
            outcome.unavailable_kind(),
            Some(UnavailableKind::Trap | UnavailableKind::LimitExceeded)
        ),
        "{outcome:?}"
    );
    let wat = r#"(module (memory (export "memory") 1)
      (func $r (call $r))
      (func (export "evaluate") (result i32) (call $r) (i32.const 0)))"#;
    let outcome = evaluate_guard(&load_wat("wasm-stack", wat), &mode("x"), &limits());
    assert_unavailable(&outcome, UnavailableKind::Trap);
    assert!(detail(&outcome).contains("stack"), "{outcome:?}");
}

#[test]
fn trap_proc_exit() {
    let wat = wat_guard(
        r#"(import "wasi_snapshot_preview1" "proc_exit" (func $exit (param i32)))"#,
        "(call $exit (i32.const 0))",
    );
    let outcome = evaluate_guard(&load_wat("exit", &wat), &mode("x"), &limits());
    assert_unavailable(&outcome, UnavailableKind::Trap);
    assert!(detail(&outcome).contains("exited"), "{outcome:?}");
}

// --- CPU: timeout and fuel --------------------------------------------------------------------

#[test]
fn timeout_typescript_infinite_loop() {
    let module = hostile();
    let started = Instant::now();
    let outcome = evaluate_guard(&module, &mode("loop"), &Limits::default());
    assert_unavailable(&outcome, UnavailableKind::Timeout);
    assert!(started.elapsed() < PROMPT, "took {:?}", started.elapsed());
}

#[test]
fn timeout_wasm_tight_loop_epoch_only() {
    // Fuel off: only epoch interruption can stop a call-free loop.
    let engine = SandboxEngine::new(EngineConfig {
        fuel: false,
        ..EngineConfig::default()
    })
    .unwrap();
    let module = engine
        .load(
            "tight-loop",
            &wat::parse_str(wat_guard("", "(loop $l (br $l))")).unwrap(),
        )
        .unwrap();
    let started = Instant::now();
    let outcome = evaluate_guard(
        &module,
        &mode("x"),
        &Limits {
            fuel: None,
            ..Limits::default()
        },
    );
    assert_unavailable(&outcome, UnavailableKind::Timeout);
    assert!(detail(&outcome).contains("deadline"), "{outcome:?}");
    let elapsed = started.elapsed();
    assert!(
        elapsed >= Limits::default().timeout && elapsed < PROMPT,
        "took {elapsed:?}"
    );
}

#[test]
fn timeout_fuel_exhaustion() {
    // Long wall-clock budget, tiny instruction budget: fuel must stop it.
    let module = load_wat("fuel-loop", &wat_guard("", "(loop $l (br $l))"));
    let generous = Limits {
        timeout: Duration::from_secs(30),
        fuel: Some(1_000_000),
        ..limits()
    };
    let started = Instant::now();
    let outcome = evaluate_guard(&module, &mode("x"), &generous);
    assert_unavailable(&outcome, UnavailableKind::Timeout);
    assert!(detail(&outcome).contains("fuel"), "{outcome:?}");
    assert!(started.elapsed() < PROMPT);
}

#[test]
fn timeout_in_start_function() {
    let wat = r#"(module (memory (export "memory") 1)
      (func $spin (loop $l (br $l)))
      (start $spin)
      (func (export "evaluate") (result i32) (i32.const 0)))"#;
    let module = load_wat("start-loop", wat);
    let started = Instant::now();
    let outcome = evaluate_guard(&module, &mode("x"), &Limits::default());
    assert_unavailable(&outcome, UnavailableKind::Timeout);
    assert!(started.elapsed() < PROMPT);
}

// --- memory -----------------------------------------------------------------------------------

#[test]
fn memory_flood_typescript_hits_limit() {
    // No fuel and a long deadline, so only the memory limit can stop these. The wall clock is
    // far above what the flood needs (well under a second idle): this test is about the memory
    // limit, and a 2 s deadline lost the race on a heavily loaded machine.
    let module = hostile();
    let unbounded_cpu = Limits {
        fuel: None,
        timeout: Duration::from_secs(30),
        total_timeout: Duration::from_secs(60),
        ..limits()
    };
    for name in ["memory", "buffer-memory"] {
        let outcome = evaluate_guard(&module, &mode(name), &unbounded_cpu);
        assert_unavailable(&outcome, UnavailableKind::LimitExceeded);
        assert!(detail(&outcome).contains("memory limit"), "{outcome:?}");
    }
}

#[test]
fn memory_grow_loop_traps_at_limit() {
    let wat = r#"(module
      (memory (export "memory") 1)
      (func (export "evaluate") (result i32)
        (loop $l (drop (memory.grow (i32.const 16))) (br $l))
        (i32.const 0)))"#;
    let outcome = evaluate_guard(&load_wat("grow", wat), &mode("x"), &limits());
    assert_unavailable(&outcome, UnavailableKind::LimitExceeded);
}

#[test]
fn memory_initial_size_over_limit_fails_instantiation() {
    // 1024 pages = 64 MiB initial, limit 32 MiB.
    let wat = r#"(module (memory (export "memory") 1024)
      (func (export "evaluate") (result i32) (i32.const 0)))"#;
    let outcome = evaluate_guard(&load_wat("big-initial", wat), &mode("x"), &limits());
    assert_unavailable(&outcome, UnavailableKind::LimitExceeded);
}

#[test]
fn memory_kernel_alloc_flood_hits_limit() {
    let wat = format!(
        r#"(module {KERNEL_PRELUDE}
          (memory (export "memory") 1)
          (func (export "evaluate") (result i32)
            (loop $l (drop (call $alloc (i64.const 65536))) (br $l))
            (i32.const 0)))"#
    );
    let outcome = evaluate_guard(&load_wat("alloc-flood", &wat), &mode("x"), &limits());
    assert_unavailable(&outcome, UnavailableKind::LimitExceeded);
}

// --- forbidden capabilities -------------------------------------------------------------------

#[track_caller]
fn assert_denied_capability(mode_name: &str, capability: &str) {
    match probe(mode_name) {
        Err((UnavailableKind::Trap, d)) => assert!(d.contains(capability), "{mode_name}: {d}"),
        other => panic!("{mode_name}: expected capability trap, got {other:?}"),
    }
}

#[test]
fn capability_clock_denied() {
    assert_denied_capability("clock", "clock_time_get");
    assert_denied_capability("clock-perf", "clock_time_get");
}

#[test]
fn capability_entropy_denied() {
    assert_denied_capability("random-crypto", "random_get");
    assert_denied_capability("random-uuid", "random_get");
}

#[test]
fn capability_math_random_is_deterministic_not_entropy() {
    // QuickJS's PRNG state is snapshotted at build time (Wizer); without random_get it replays
    // the same sequence on every fresh instance. Documented: not an entropy source.
    let first = probe("random-math").expect("Math.random is callable");
    for _ in 0..20 {
        assert_eq!(probe("random-math").expect("callable"), first);
    }
}

#[test]
fn capability_network_denied() {
    assert_denied_capability("http", "http_request");
    assert_denied_capability("fetch", "http_request");
}

#[test]
fn capability_vars_and_config_denied() {
    assert_denied_capability("var", "var_set");
    assert_eq!(probe("var-read").unwrap(), "none");
    assert_eq!(probe("config").unwrap(), "none");
}

#[test]
fn capability_no_node_or_browser_globals() {
    assert_eq!(probe("globals").unwrap(), "");
}

#[test]
fn capability_wasi_direct_calls() {
    // Direct calls, bypassing QuickJS: clock and entropy trap; environment is empty; there are
    // no preopened directories (fd 3 is EBADF) and no stdin.
    let clock = wat_guard(
        r#"(import "wasi_snapshot_preview1" "clock_time_get" (func $clock (param i32 i64 i32) (result i32)))"#,
        "(drop (call $clock (i32.const 0) (i64.const 1) (i32.const 1024)))",
    );
    let outcome = evaluate_guard(&load_wat("clock", &clock), &mode("x"), &limits());
    assert!(detail(&outcome).contains("clock_time_get"), "{outcome:?}");

    let random = wat_guard(
        r#"(import "wasi_snapshot_preview1" "random_get" (func $rand (param i32 i32) (result i32)))"#,
        "(drop (call $rand (i32.const 1024) (i32.const 8)))",
    );
    let outcome = evaluate_guard(&load_wat("random", &random), &mode("x"), &limits());
    assert!(detail(&outcome).contains("random_get"), "{outcome:?}");

    // Each check traps (unreachable) if the host does not answer as expected.
    let fs_env = wat_guard(
        r#"(import "wasi_snapshot_preview1" "environ_sizes_get" (func $env (param i32 i32) (result i32)))
           (import "wasi_snapshot_preview1" "fd_prestat_get" (func $prestat (param i32 i32) (result i32)))
           (import "wasi_snapshot_preview1" "fd_read" (func $read (param i32 i32 i32 i32) (result i32)))"#,
        r#"(i32.store (i32.const 1024) (i32.const 77))
           (i32.store (i32.const 1028) (i32.const 77))
           (if (i32.ne (call $env (i32.const 1024) (i32.const 1028)) (i32.const 0)) (then unreachable))
           (if (i32.ne (i32.load (i32.const 1024)) (i32.const 0)) (then unreachable))
           (if (i32.ne (i32.load (i32.const 1028)) (i32.const 0)) (then unreachable))
           (if (i32.ne (call $prestat (i32.const 3) (i32.const 1100)) (i32.const 8)) (then unreachable))
           (if (i32.ne (call $read (i32.const 0) (i32.const 1200) (i32.const 1) (i32.const 1300)) (i32.const 8)) (then unreachable))"#,
    );
    assert_eq!(
        evaluate_guard(&load_wat("fs-env", &fs_env), &mode("x"), &limits()),
        GuardOutcome::Allowed
    );
}

#[test]
fn verify_forbidden_imports_rejected_at_load() {
    let forbidden = [
        (
            "wasi_snapshot_preview1",
            "path_open",
            "(param i32 i32 i32 i32 i32 i64 i64 i32 i32) (result i32)",
        ),
        (
            "wasi_snapshot_preview1",
            "sock_accept",
            "(param i32 i32 i32) (result i32)",
        ),
        (
            "wasi_snapshot_preview1",
            "sock_send",
            "(param i32 i32 i32 i32 i32) (result i32)",
        ),
        (
            "wasi_snapshot_preview1",
            "poll_oneoff",
            "(param i32 i32 i32 i32) (result i32)",
        ),
        (
            "wasi_snapshot_preview1",
            "args_get",
            "(param i32 i32) (result i32)",
        ),
        (
            "wasi_snapshot_preview1",
            "proc_raise",
            "(param i32) (result i32)",
        ),
        ("extism:host/env", "input_set", "(param i64 i64)"),
        ("extism:host/user", "anything", "(param i64) (result i64)"),
        ("env", "system", "(param i32) (result i32)"),
    ];
    for (module, name, sig) in forbidden {
        let wat = format!(
            r#"(module (import "{module}" "{name}" (func {sig}))
                 (memory (export "memory") 1)
                 (func (export "evaluate") (result i32) (i32.const 0)))"#
        );
        let err = engine()
            .load("forbidden", &wat::parse_str(&wat).unwrap())
            .unwrap_err();
        assert!(
            matches!(err, VerifyError::ForbiddenImport { .. }),
            "{module}::{name}: {err:?}"
        );
    }
    // Imported memory (sharing host memory) is forbidden too.
    let wat = r#"(module (import "extism:host/env" "memory" (memory 1))
      (func (export "evaluate") (result i32) (i32.const 0)))"#;
    let err = engine()
        .load("forbidden", &wat::parse_str(wat).unwrap())
        .unwrap_err();
    assert!(
        matches!(err, VerifyError::ForbiddenImport { .. }),
        "{err:?}"
    );
}

#[test]
fn verify_bad_signatures_exports_and_features_rejected() {
    let cases = [
        // Allowed name, wrong signature.
        r#"(module (import "wasi_snapshot_preview1" "clock_time_get" (func (param i32)))
             (memory (export "memory") 1) (func (export "evaluate") (result i32) (i32.const 0)))"#,
        // Missing evaluate / wrong evaluate type / missing memory.
        r#"(module (memory (export "memory") 1))"#,
        r#"(module (memory (export "memory") 1) (func (export "evaluate")))"#,
        r#"(module (func (export "evaluate") (result i32) (i32.const 0)))"#,
        // Disabled wasm features: SIMD, shared memory (threads), memory64, multi-memory.
        r#"(module (memory (export "memory") 1)
             (func (export "evaluate") (result i32) (drop (v128.const i64x2 0 0)) (i32.const 0)))"#,
        r#"(module (memory (export "memory") 1 1 shared) (func (export "evaluate") (result i32) (i32.const 0)))"#,
        r#"(module (memory (export "memory") i64 1) (func (export "evaluate") (result i32) (i32.const 0)))"#,
        r#"(module (memory (export "memory") 1) (memory 1) (func (export "evaluate") (result i32) (i32.const 0)))"#,
    ];
    for wat in cases {
        let bytes = wat::parse_str(wat).unwrap();
        let err = engine().load("bad", &bytes).unwrap_err();
        assert!(
            matches!(
                err,
                VerifyError::Link(_) | VerifyError::MissingExport(_) | VerifyError::Compile(_)
            ),
            "{wat}: {err:?}"
        );
    }
    assert!(matches!(
        engine().load("bad", b"\0asm garbage"),
        Err(VerifyError::Compile(_))
    ));
}

// --- determinism and isolation ----------------------------------------------------------------

#[test]
fn determinism_1000_repeated_calls() {
    let module = reference();
    let deny = envelope("tenant-a", job("commercial", 500_001, 3, false, Some(true)));
    let first = evaluate_guard(&module, &deny, &limits());
    assert!(matches!(first, GuardOutcome::Denied { .. }));
    for _ in 0..1000 {
        assert_eq!(evaluate_guard(&module, &deny, &limits()), first);
    }
}

#[test]
fn isolation_no_state_survives_between_calls_or_tenants() {
    let module = hostile();
    for i in 0..50 {
        let tenant = if i % 2 == 0 { "tenant-a" } else { "tenant-b" };
        let input = envelope(tenant, json!({ "mode": "state" }));
        let (result, _) = module.run(
            &input,
            &limits(),
            Instant::now() + limits().timeout,
            &CancelToken::new(),
        );
        let output: serde_json::Value = serde_json::from_slice(&result.unwrap()).unwrap();
        // Module-level counter and retained array start fresh every time.
        assert_eq!(output["message"], format!("1:{tenant}"));
    }
}

#[test]
fn isolation_concurrent_tenants_see_only_their_input() {
    let module = Arc::new(hostile());
    let handles: Vec<_> = (0..32)
        .map(|i| {
            let module = Arc::clone(&module);
            thread::spawn(move || {
                let tenant = format!("tenant-{i}");
                for _ in 0..10 {
                    let input = envelope(&tenant, json!({ "mode": "echo-tenant" }));
                    let (result, _) = module.run(
                        &input,
                        &limits(),
                        Instant::now() + limits().timeout,
                        &CancelToken::new(),
                    );
                    let output: serde_json::Value =
                        serde_json::from_slice(&result.unwrap()).unwrap();
                    assert_eq!(output["message"], tenant);
                }
            })
        })
        .collect();
    for handle in handles {
        handle.join().unwrap();
    }
}

// --- cancellation -----------------------------------------------------------------------------

#[test]
fn cancel_running_evaluation() {
    let module = hostile();
    let cancel = CancelToken::new();
    let long = Limits {
        timeout: Duration::from_secs(30),
        fuel: None,
        ..limits()
    };
    let canceller = {
        let cancel = cancel.clone();
        thread::spawn(move || {
            thread::sleep(Duration::from_millis(50));
            cancel.cancel();
        })
    };
    let started = Instant::now();
    let (outcome, _) = evaluate_guard_with(&module, &mode("loop"), &long, &cancel, None);
    canceller.join().unwrap();
    assert_unavailable(&outcome, UnavailableKind::Cancelled);
    assert!(started.elapsed() < PROMPT, "took {:?}", started.elapsed());
}

#[test]
fn cancel_before_start_never_runs_guest() {
    let cancel = CancelToken::new();
    cancel.cancel();
    let (outcome, _) = evaluate_guard_with(&hostile(), &mode("allow"), &limits(), &cancel, None);
    assert_unavailable(&outcome, UnavailableKind::Cancelled);
}

// --- concurrency ------------------------------------------------------------------------------

#[test]
fn concurrency_32_parallel_evaluations() {
    let module = Arc::new(reference());
    let handles: Vec<_> = (0..32)
        .map(|i| {
            let module = Arc::clone(&module);
            thread::spawn(move || {
                for j in 0..10 {
                    let value = 500_000 + u64::from((i + j) % 2 == 1);
                    let outcome = evaluate_guard(
                        &module,
                        &envelope("tenant-a", job("commercial", value, 0, false, None)),
                        &limits(),
                    );
                    if value > 500_000 {
                        assert!(
                            matches!(outcome, GuardOutcome::Denied { .. }),
                            "{outcome:?}"
                        );
                    } else {
                        assert_eq!(outcome, GuardOutcome::Allowed);
                    }
                }
            })
        })
        .collect();
    for handle in handles {
        handle.join().unwrap();
    }
}

#[test]
fn concurrency_noisy_neighbour_timeout_does_not_disturb_others() {
    // Same module: one tenant spins until its deadline while 31 others run normal calls.
    // Per-store deadlines mean the spinner's timeout never interrupts its neighbours.
    let module = Arc::new(hostile());
    let spinner = {
        let module = Arc::clone(&module);
        thread::spawn(move || {
            for _ in 0..5 {
                let spin = Limits {
                    fuel: None,
                    ..Limits::default()
                };
                let outcome = evaluate_guard(&module, &mode("loop"), &spin);
                assert_unavailable(&outcome, UnavailableKind::Timeout);
            }
        })
    };
    let others: Vec<_> = (0..31)
        .map(|_| {
            let module = Arc::clone(&module);
            thread::spawn(move || {
                for _ in 0..20 {
                    assert_eq!(
                        evaluate_guard(&module, &mode("allow"), &limits()),
                        GuardOutcome::Allowed
                    );
                }
            })
        })
        .collect();
    spinner.join().unwrap();
    for handle in others {
        handle.join().unwrap();
    }
}

#[test]
fn concurrency_admission_bounds_parallel_executions() {
    // One permit: while a spinner holds it, a second evaluation queues and times out at its own
    // deadline instead of oversubscribing the CPU.
    let engine = SandboxEngine::new(EngineConfig {
        max_concurrent: 1,
        ..EngineConfig::default()
    })
    .unwrap();
    let spin = Arc::new(
        engine
            .load(
                "spin",
                &wat::parse_str(wat_guard("", "(loop $l (br $l))")).unwrap(),
            )
            .unwrap(),
    );
    let quick = engine
        .load("quick", &wat::parse_str(wat_guard("", "")).unwrap())
        .unwrap();
    let holder = {
        let spin = Arc::clone(&spin);
        thread::spawn(move || {
            let hold = Limits {
                timeout: Duration::from_secs(3),
                fuel: None,
                ..Limits::default()
            };
            evaluate_guard(&spin, &mode("x"), &hold)
        })
    };
    // Don't assume the holder owns the permit after a fixed sleep (flaky under load): retry a
    // short-deadline evaluation until it reports being *queued*, bounded well inside the holder's
    // 3 s budget. Before the holder is admitted the quick guard simply runs (or, on a saturated
    // machine, times out while executing), neither of which says "queued".
    let short = Limits {
        timeout: Duration::from_millis(50),
        ..Limits::default()
    };
    let waiting_since = Instant::now();
    let outcome = loop {
        let outcome = evaluate_guard(&quick, &mode("x"), &short);
        if outcome.unavailable_kind() == Some(UnavailableKind::Timeout)
            && detail(&outcome).contains("queued")
        {
            break outcome;
        }
        assert!(
            waiting_since.elapsed() < Duration::from_secs(2),
            "holder never took the only permit: {outcome:?}"
        );
        thread::sleep(Duration::from_millis(10));
    };
    assert_unavailable(&outcome, UnavailableKind::Timeout);
    assert_unavailable(&holder.join().unwrap(), UnavailableKind::Timeout);
    // Permit released: the quick guard now runs.
    assert_eq!(
        evaluate_guard(&quick, &mode("x"), &Limits::default()),
        GuardOutcome::Allowed
    );
}

// --- multiple guards (hook aggregation) -------------------------------------------------------

#[test]
fn hook_deny_wins_in_stable_feature_order() {
    let compliance = load("a-compliance", "before-complete");
    let deny = load("b-deny", "deny-all");
    let allow = load("c-allow", "allow-all");
    let over = envelope("tenant-a", job("commercial", 500_001, 0, false, None));
    let at = envelope("tenant-a", job("commercial", 500_000, 0, false, None));
    let cancel = CancelToken::new();

    // Given in reverse order; reasons come back sorted by feature id.
    let guards = [allow.clone(), deny, compliance.clone()];
    let GuardOutcome::Denied { reasons } = evaluate_hook(&guards, &over, &limits(), &cancel) else {
        panic!()
    };
    let order: Vec<_> = reasons
        .iter()
        .map(|r| (r.feature.as_str(), r.reason_code.as_deref()))
        .collect();
    assert_eq!(
        order,
        [
            ("a-compliance", Some("compliance.photos_missing")),
            ("b-deny", Some("test.always_deny"))
        ]
    );

    let GuardOutcome::Denied { reasons } = evaluate_hook(&guards, &at, &limits(), &cancel) else {
        panic!()
    };
    assert_eq!(reasons.len(), 1);
    assert_eq!(reasons[0].feature, "b-deny");

    assert_eq!(
        evaluate_hook(&[allow, compliance], &at, &limits(), &cancel),
        GuardOutcome::Allowed
    );
    assert_eq!(
        evaluate_hook(&[], &at, &limits(), &cancel),
        GuardOutcome::Allowed
    );

    // Max reasons is enforced.
    let capped = Limits {
        max_reasons: 1,
        ..limits()
    };
    let GuardOutcome::Denied { reasons } = evaluate_hook(&guards, &over, &capped, &cancel) else {
        panic!()
    };
    assert_eq!(reasons.len(), 1);
}

#[test]
fn hook_unavailable_guard_fails_closed_and_wins_over_deny_and_allow() {
    let deny = load("a-deny", "deny-all");
    let broken = load("b-hostile", "hostile"); // no `mode` in a job input -> throws
    let allow = load("c-allow", "allow-all");
    let input = envelope("tenant-a", job("commercial", 1, 0, false, None));
    let outcome = evaluate_hook(
        &[allow, broken, deny],
        &input,
        &limits(),
        &CancelToken::new(),
    );
    assert_unavailable(&outcome, UnavailableKind::Trap);
    // Precedence unavailable > denied; the denial collected before the failure is kept.
    let wire = serde_json::to_value(outcome.to_evaluation_outcome(3, TRACE_ID)).unwrap();
    assert_eq!(
        wire,
        json!({
            "outcome": "unavailable",
            "unavailable": { "kind": "trap", "feature": "b-hostile" },
            "reasons": [{ "feature": "a-deny", "reasonCode": "test.always_deny", "message": "this guard always denies" }],
            "generation": 3,
            "traceId": TRACE_ID
        })
    );
    validate_value(Document::EvaluationOutcome, &wire).unwrap();
}

#[test]
fn hook_validates_the_envelope_once_before_any_guard() {
    let allow = load("allow", "allow-all");
    let bad = br#"{"protocol":1}"#;
    for guards in [vec![], vec![allow]] {
        let outcome = evaluate_hook(&guards, bad, &limits(), &CancelToken::new());
        assert_unavailable(&outcome, UnavailableKind::InvalidInput);
        let GuardOutcome::Unavailable(u) = outcome else {
            unreachable!()
        };
        assert_eq!(u.unavailability.feature, None, "call-level failure");
    }
}

#[test]
fn hook_guard_count_and_total_budget_enforced() {
    let allow = load("allow", "allow-all");
    let input = envelope("tenant-a", json!({}));
    let many = vec![allow.clone(); limits().max_guards + 1];
    assert_unavailable(
        &evaluate_hook(&many, &input, &limits(), &CancelToken::new()),
        UnavailableKind::LimitExceeded,
    );

    // Per-guard timeout 5 s, total 100 ms: the spinning guard is cut at the total budget.
    let spin = load_wat("z-spin", &wat_guard("", "(loop $l (br $l))"));
    let budget = Limits {
        timeout: Duration::from_secs(5),
        fuel: None,
        total_timeout: Duration::from_millis(100),
        ..limits()
    };
    let started = Instant::now();
    let outcome = evaluate_hook(&[allow, spin], &input, &budget, &CancelToken::new());
    assert_unavailable(&outcome, UnavailableKind::Timeout);
    assert!(started.elapsed() < PROMPT, "took {:?}", started.elapsed());
}

// --- module cache -----------------------------------------------------------------------------

#[test]
fn module_cache_shares_verified_artifact_by_digest() {
    let bytes = guest_bytes("allow-all");
    let started = Instant::now();
    let a = engine().load("one", &bytes).unwrap();
    let miss = started.elapsed();
    let started = Instant::now();
    let b = engine().load("two", &bytes).unwrap();
    let hit = started.elapsed();
    // A hit only hashes the bytes; a miss also compiles 2.4 MB with Cranelift.
    assert!(hit * 4 < miss, "cache hit {hit:?} vs miss {miss:?}");
    assert_eq!(a.digest(), b.digest());
    assert_eq!(b.feature(), "two");
}
