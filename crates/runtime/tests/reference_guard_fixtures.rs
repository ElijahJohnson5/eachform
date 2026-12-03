//! Cross-check: the compiled TypeScript reference guard, run in the sandbox, against the shared
//! expected results in `protocol/fixtures/guards/installation-compliance.json`. The same file is
//! asserted by the reference rule in `crates/protocol` and `packages/protocol` and by the guard's
//! own vitest suite, so the rule, the TypeScript guard and the compiled WASM cannot drift apart.
#![allow(
    clippy::expect_used,
    clippy::panic,
    reason = "integration tests; clippy.toml's allow-*-in-tests only covers #[test] fns"
)]

mod common;

use std::time::Duration;

use adaptive_protocol::{Document, GuardEnvelope, decode, validate_value};
use adaptive_runtime::sandbox::{GuardOutcome, Limits, evaluate_guard};
use common::load;
use serde_json::{Value, json};

fn fixture(path: &str) -> Vec<u8> {
    let path = std::path::PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("../../protocol/fixtures")
        .join(path);
    std::fs::read(&path).unwrap_or_else(|e| panic!("{}: {e}", path.display()))
}

#[test]
fn reference_guard_matches_shared_fixture_expectations() {
    let guards: Value = serde_json::from_slice(&fixture("guards/installation-compliance.json"))
        .expect("guard fixtures are json");
    let feature = guards["feature"].as_str().expect("feature");
    let cases = guards["cases"].as_object().expect("cases");
    assert!(
        cases.len() >= 13,
        "expected the full case list, got {}",
        cases.len()
    );

    let module = load(feature, "before-complete");
    // Fuel still bounds the work; a generous wall clock keeps a busy machine from flaking.
    let limits = Limits {
        timeout: Duration::from_secs(2),
        ..Limits::default()
    };
    let mut failures = Vec::new();
    for (path, expected) in cases {
        // The fixture's own bytes (pretty-printed, one with `500000.0`), as a host would send them.
        let bytes = fixture(path);
        let outcome = evaluate_guard(&module, &bytes, &limits);
        let actual = match &outcome {
            GuardOutcome::Allowed => json!({ "allowed": true }),
            GuardOutcome::Denied { reasons } => match reasons.as_slice() {
                [reason] => {
                    assert_eq!(reason.feature, feature, "{path}");
                    json!({ "allowed": false, "reasonCode": reason.reason_code })
                }
                other => panic!("{path}: expected one reason, got {other:?}"),
            },
            GuardOutcome::Unavailable(u) => json!({ "unavailable": u.detail }),
        };
        if &actual != expected {
            failures.push(format!("{path}: expected {expected}, got {actual}"));
        }

        // The outcome the host would receive is a valid protocol document.
        let envelope: GuardEnvelope = decode(&bytes).expect("fixture envelope decodes");
        let wire =
            serde_json::to_value(outcome.to_evaluation_outcome(1, envelope.context.trace_id))
                .expect("serialize outcome");
        if let Err(error) = validate_value(Document::EvaluationOutcome, &wire) {
            failures.push(format!("{path}: outcome {wire} invalid: {error}"));
        }
    }
    assert!(failures.is_empty(), "{failures:#?}");
}
