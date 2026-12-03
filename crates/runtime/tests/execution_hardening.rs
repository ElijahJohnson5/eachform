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

#[track_caller]
fn assert_kind(outcome: &GuardOutcome, kind: UnavailableKind) {
    assert_eq!(outcome.unavailable_kind(), Some(kind), "{outcome:?}");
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
