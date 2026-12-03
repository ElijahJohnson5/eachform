//! H1b: regression tests for the guard execution hardening (security review findings 3, 4, 6, 7,
//! 9, 10, 11 and 13; see `docs/phase0/sandbox.md` "Execution hardening (H1b)"). The review's own
//! proofs of concept live in `review_sandbox.rs`; these cover the remaining entry points and
//! knobs.
#![allow(
    clippy::expect_used,
    clippy::panic,
    clippy::unwrap_used,
    reason = "integration tests; clippy.toml's allow-*-in-tests only covers #[test] fns"
)]

mod common;

use std::time::{Duration, Instant};

use adaptive_runtime::sandbox::{
    CancelToken, EngineConfig, GuardOutcome, Limits, LimitsError, SandboxEngine, UnavailableKind,
    evaluate_guard_with, evaluate_hook,
};
use common::*;
use serde_json::json;

#[track_caller]
fn assert_kind(outcome: &GuardOutcome, kind: UnavailableKind) {
    assert_eq!(outcome.unavailable_kind(), Some(kind), "{outcome:?}");
}

// --- F3: guests run on runtime-owned threads ----------------------------------------------------

const RECURSE: &str = r#"(module (memory (export "memory") 1)
  (func $r (param i64 i64 i64 i64)
    (call $r (local.get 0) (local.get 1) (local.get 2) (local.get 3)))
  (func (export "evaluate") (result i32)
    (call $r (i64.const 0) (i64.const 0) (i64.const 0) (i64.const 0)) (i32.const 0)))"#;

/// Far below musl's 128 KiB default thread stack and the 512 KiB wasm stack limit.
const TINY_STACK: usize = 32 * 1024;

/// Every entry point, called cold (first schema use in this process) from a 32 KiB thread, with
/// guests recursing to the wasm stack limit and an envelope nested to the protocol's depth limit.
/// Before H1b the guest recursion alone aborted the process below ~576 KiB, and envelope
/// validation on the caller's thread needed ~200 KiB.
#[test]
fn every_entry_point_is_safe_from_a_tiny_caller_stack() {
    let wat = load_wat("recurse", RECURSE);
    let ts = load("hostile", "hostile");
    let deep = envelope(
        "tenant-a",
        (0..29).fold(json!({ "mode": "x" }), |inner, _| json!({ "a": inner })),
    );
    let (recurse, stack) = (mode("x"), mode("stack"));
    let outcomes = std::thread::Builder::new()
        .stack_size(TINY_STACK)
        .spawn(move || {
            let limits = Limits {
                timeout: Duration::from_secs(5),
                total_timeout: Duration::from_secs(10),
                ..Limits::default()
            };
            let cancel = CancelToken::new();
            let raw = wat.run(&recurse, &limits, Instant::now() + limits.timeout, &cancel);
            [
                evaluate_guard_with(&wat, &deep, &limits, &cancel, None).0,
                evaluate_guard_with(&wat, &recurse, &limits, &cancel, None).0,
                evaluate_hook(&[ts], &stack, &limits, &cancel),
                GuardOutcome::unavailable(raw.0.unwrap_err().kind, "raw", ""),
            ]
        })
        .unwrap()
        .join()
        .unwrap();
    for outcome in &outcomes {
        assert!(
            matches!(
                outcome.unavailable_kind(),
                Some(UnavailableKind::Trap | UnavailableKind::LimitExceeded)
            ),
            "{outcome:?}"
        );
    }
}

// --- F10: limits and engine configuration are validated -----------------------------------------

#[test]
fn invalid_limits_are_call_level_limit_exceeded_on_every_entry_point() {
    let module = load_wat("allow", &wat_guard("", ""));
    let input = mode("x");
    let cancel = CancelToken::new();
    for limits in [
        Limits {
            total_timeout: Duration::MAX,
            ..Limits::default()
        },
        Limits {
            max_input_bytes: 0,
            ..Limits::default()
        },
        Limits {
            fuel: Some(0),
            ..Limits::default()
        },
        Limits {
            max_guards: 0,
            ..Limits::default()
        },
    ] {
        let (outcome, stats) = evaluate_guard_with(&module, &input, &limits, &cancel, None);
        assert_kind(&outcome, UnavailableKind::LimitExceeded);
        assert_eq!(stats.elapsed, Duration::ZERO, "guest must not run");
        let GuardOutcome::Unavailable(u) = &outcome else {
            unreachable!()
        };
        assert_eq!(u.unavailability.feature, None, "call-level failure");
        assert!(u.detail.starts_with("invalid limits"), "{}", u.detail);

        // Also for an empty hook: the configuration is wrong whatever is installed.
        for guards in [vec![], vec![module.clone()]] {
            assert_kind(
                &evaluate_hook(&guards, &input, &limits, &cancel),
                UnavailableKind::LimitExceeded,
            );
        }

        let (result, _) = module.run(&input, &limits, Instant::now(), &cancel);
        assert_eq!(result.unwrap_err().kind, UnavailableKind::LimitExceeded);
    }
}

#[test]
fn invalid_engine_config_is_a_typed_error() {
    for (field, config) in [
        (
            "max_concurrent",
            EngineConfig {
                max_concurrent: 0,
                ..EngineConfig::default()
            },
        ),
        (
            "epoch_tick",
            EngineConfig {
                epoch_tick: Duration::ZERO,
                ..EngineConfig::default()
            },
        ),
    ] {
        assert_eq!(config.validate().unwrap_err().field, field);
        let error = SandboxEngine::new(config).unwrap_err();
        let typed = error
            .downcast_ref::<LimitsError>()
            .unwrap_or_else(|| panic!("not a LimitsError: {error:#}"));
        assert_eq!(typed.field, field);
    }
    assert_eq!(EngineConfig::default().validate(), Ok(()));
}
