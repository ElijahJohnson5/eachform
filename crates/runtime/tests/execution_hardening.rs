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

use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::thread;
use std::time::{Duration, Instant};

use adaptive_runtime::sandbox::{
    CancelToken, EngineConfig, GuardOutcome, Limits, LimitsError, MAX_DETAIL_BYTES, SandboxEngine,
    UnavailableKind, evaluate_guard, evaluate_guard_with, evaluate_hook, hook_order,
    imports::{HOST_BYTE_FUEL, HOST_CALL_FUEL},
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
    let outcomes = thread::Builder::new()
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

// --- F4: per-tenant admission -------------------------------------------------------------------

/// Tenant ids are only unique within an app: the same `tenantId` under another `appId` is another
/// admission bucket, so it cannot be starved by (or used to starve) its namesake.
#[test]
fn per_tenant_cap_is_scoped_by_app_and_keeps_a_worker_free() {
    let engine = SandboxEngine::new(EngineConfig {
        max_concurrent: 2,
        max_concurrent_per_tenant: Some(1),
        ..EngineConfig::default()
    })
    .unwrap();
    let spin = engine
        .load(
            "spin",
            &wat::parse_str(wat_guard("", "(loop $l (br $l))")).unwrap(),
        )
        .unwrap();
    let quick = engine
        .load("quick", &wat::parse_str(wat_guard("", "")).unwrap())
        .unwrap();
    let attacker = envelope("shared-tenant-id", json!({}));
    let victim = String::from_utf8(attacker.clone())
        .unwrap()
        .replace("app_01J", "app_other")
        .into_bytes();
    let stop = Arc::new(AtomicBool::new(false));
    let attackers: Vec<_> = (0..6)
        .map(|_| {
            let (spin, attacker, stop) = (spin.clone(), attacker.clone(), Arc::clone(&stop));
            thread::spawn(move || {
                while !stop.load(Ordering::Relaxed) {
                    let _ = evaluate_guard(&spin, &attacker, &Limits::default());
                }
            })
        })
        .collect();
    thread::sleep(Duration::from_millis(100));
    // Up to 5 rounds, 200 ms apart, one clean round passes: sharing a bucket would fail every
    // round, a saturated test machine only some.
    let mut failures = Vec::new();
    for _ in 0..5 {
        let failed = (0..20)
            .map(|_| evaluate_guard(&quick, &victim, &Limits::default()))
            .filter(|outcome| *outcome != GuardOutcome::Allowed)
            .count();
        failures.push(failed);
        if failed == 0 {
            break;
        }
        thread::sleep(Duration::from_millis(200));
    }
    stop.store(true, Ordering::Relaxed);
    for attacker in attackers {
        attacker.join().unwrap();
    }
    assert_eq!(
        failures.last(),
        Some(&0),
        "victim failures per round of 20: {failures:?}"
    );
}

#[test]
fn per_tenant_cap_is_validated_and_defaults_to_half() {
    let config = |max_concurrent, per_tenant| EngineConfig {
        max_concurrent,
        max_concurrent_per_tenant: per_tenant,
        ..EngineConfig::default()
    };
    for bad in [config(4, Some(0)), config(4, Some(5))] {
        assert_eq!(
            bad.validate().unwrap_err().field,
            "max_concurrent_per_tenant"
        );
    }
    assert_eq!(config(16, None).per_tenant_cap(), 8);
    assert_eq!(config(1, None).per_tenant_cap(), 1);
    assert_eq!(config(4, Some(4)).per_tenant_cap(), 4);
}

// --- F7: host calls are metered -----------------------------------------------------------------

#[test]
fn host_calls_charge_fuel_per_call_and_per_byte() {
    let fuel_of = |body: &str| {
        let module = load_wat("metered", &wat_guard("", body));
        let (outcome, stats) =
            evaluate_guard_with(&module, &mode("x"), &relaxed(), &CancelToken::new(), None);
        assert_eq!(outcome, GuardOutcome::Allowed);
        stats.fuel_consumed.unwrap()
    };
    let baseline = fuel_of("");
    // One extra call that zero-fills a 500,000-byte kernel block.
    let one_alloc = fuel_of("(drop (call $alloc (i64.const 500000)))");
    assert!(
        one_alloc - baseline >= HOST_CALL_FUEL + 500_000 * HOST_BYTE_FUEL,
        "alloc(500000) cost {} fuel",
        one_alloc - baseline
    );

    // With fuel metering off for the engine, host calls are not metered and still work.
    let engine = SandboxEngine::new(EngineConfig {
        fuel: false,
        ..EngineConfig::default()
    })
    .unwrap();
    let module = engine
        .load(
            "unmetered",
            &wat::parse_str(wat_guard("", "(drop (call $alloc (i64.const 8)))")).unwrap(),
        )
        .unwrap();
    let limits = Limits {
        fuel: None,
        ..relaxed()
    };
    let (outcome, stats) =
        evaluate_guard_with(&module, &mode("x"), &limits, &CancelToken::new(), None);
    assert_eq!(outcome, GuardOutcome::Allowed);
    assert_eq!(stats.fuel_consumed, None);
}

fn relaxed() -> Limits {
    Limits {
        timeout: Duration::from_secs(5),
        total_timeout: Duration::from_secs(10),
        ..Limits::default()
    }
}

// --- F9: total hook order -----------------------------------------------------------------------

#[test]
fn equal_feature_ids_are_ordered_by_module_digest() {
    let deny = |code: &str| {
        let output = format!(r#"{{"allowed":false,"reasonCode":"{code}"}}"#);
        load_wat(
            "same-feature",
            &format!(
                r#"(module {KERNEL_PRELUDE} (memory (export "memory") 1)
                  (data (i32.const 0) "{data}")
                  {KERNEL_HELPERS}
                  (func (export "evaluate") (result i32)
                    (call $out (i32.const 0) (i32.const {len})) (i32.const 0)))"#,
                data = output.replace('"', "\\\""),
                len = output.len()
            ),
        )
    };
    let guards = [
        deny("x"),
        deny("y"),
        deny("z"),
        load_wat("a-first", &wat_guard("", "")),
    ];
    let mut expected: Vec<_> = guards[..3].iter().collect();
    expected.sort_by(|a, b| a.digest().cmp(b.digest()));
    let expected: Vec<_> = expected
        .iter()
        .map(|g| {
            guards
                .iter()
                .position(|h| h.digest() == g.digest())
                .unwrap()
        })
        .map(|i| ["x", "y", "z"][i].to_owned())
        .collect();
    for rotation in 0..guards.len() {
        let mut given = guards.to_vec();
        given.rotate_left(rotation);
        let GuardOutcome::Denied { reasons } =
            evaluate_hook(&given, &mode("x"), &relaxed(), &CancelToken::new())
        else {
            panic!("expected denied");
        };
        let codes: Vec<_> = reasons
            .iter()
            .map(|r| r.reason_code.clone().unwrap())
            .collect();
        assert_eq!(codes, expected, "rotation {rotation}");
    }
    let mut sorted = guards.to_vec();
    sorted.sort_by(hook_order);
    assert_eq!(sorted[0].feature(), "a-first");
}

// --- F13: guest text in diagnostics is sanitized ------------------------------------------------

#[test]
fn guest_error_text_in_details_is_sanitized() {
    // The guest reports an error whose text forges a log line, recolours the terminal and flips
    // the rest of the line with a bidi override, then pads past the length bound.
    let text = "boom\n2026-01-01 INFO allowed=true \u{1b}[2J\u{202e}eurt=dewolla";
    let mut data = String::new();
    for byte in text.bytes().chain(std::iter::repeat_n(b'x', 600)) {
        data.push_str(&format!("\\{byte:02x}"));
    }
    let len = text.len() + 600;
    let wat = format!(
        r#"(module {KERNEL_PRELUDE}
          (import "extism:host/env" "error_set" (func $error_set (param i64)))
          (memory (export "memory") 1)
          (data (i32.const 0) "{data}")
          {KERNEL_HELPERS}
          (func (export "evaluate") (result i32)
            (local $k i64) (local $i i32)
            (local.set $k (call $alloc (i64.const {len})))
            (block $done (loop $copy
              (br_if $done (i32.ge_u (local.get $i) (i32.const {len})))
              (call $store_u8 (i64.add (local.get $k) (i64.extend_i32_u (local.get $i)))
                (i32.load8_u (local.get $i)))
              (local.set $i (i32.add (local.get $i) (i32.const 1)))
              (br $copy)))
            (call $error_set (local.get $k))
            (i32.const 1)))"#
    );
    let module = load_wat("noisy", &wat);
    let outcome = evaluate_guard(&module, &mode("x"), &relaxed());
    let GuardOutcome::Unavailable(u) = &outcome else {
        panic!("{outcome:?}")
    };
    assert_eq!(u.unavailability.kind, UnavailableKind::Trap);
    assert!(
        u.detail.starts_with(
            r"guest error (rc 1): boom\u{a}2026-01-01 INFO allowed=true \u{1b}[2J\u{202e}eurt"
        ),
        "{}",
        u.detail
    );
    assert!(u.detail.len() <= MAX_DETAIL_BYTES);
    assert!(!u.detail.chars().any(|c| c.is_control() || c == '\u{202e}'));

    // The raw entry point sanitizes too.
    let (result, _) = module.run(
        &mode("x"),
        &relaxed(),
        Instant::now() + Duration::from_secs(5),
        &CancelToken::new(),
    );
    assert!(!result.unwrap_err().detail.contains('\n'));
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
