//! Mixed bundles and provider suites (ADR-0026) in real build containers (Docker-backed; see
//! `support::docker_tests`): a template with pinned pages and a guard builds into one artifact,
//! and the lease's provider suites run on the built artifact as evidence without ever failing
//! the build.

#![allow(
    clippy::expect_used,
    clippy::panic,
    clippy::print_stderr,
    clippy::unwrap_used,
    reason = "test code: helpers outside #[test] functions too"
)]

mod support;

use std::time::Duration;

use eachform_build_worker::evidence::Suite;
use eachform_build_worker::report::{Outcome, TestOutcome};
use eachform_protocol::{ProviderSuite, canonical_json, digest_bytes};
use serde_json::{Value, json};
use support::{
    build, build_with_suites, builder, codes, containers, docker_tests, example, label,
    sandbox_config, with_file,
};

fn suite_file(name: &str) -> Value {
    let path = support::repo().join(format!(
        "apps/reference-field-service/eachform/suites/{name}.suite.json"
    ));
    serde_json::from_slice(&std::fs::read(path).unwrap()).unwrap()
}

fn lease_suite(fixtures: &Value, revision: u32) -> ProviderSuite {
    let Value::Object(map) = fixtures.clone() else {
        panic!("a fixture document is an object")
    };
    ProviderSuite {
        hook: "job.beforeComplete".into(),
        revision,
        digest: digest_bytes(&canonical_json(fixtures).unwrap())
            .as_str()
            .to_owned(),
        fixtures: map,
    }
}

fn failed(tests: &[eachform_protocol::TestResult]) -> Vec<&str> {
    tests
        .iter()
        .filter(|t| t.outcome == TestOutcome::Failed)
        .map(|t| t.name.as_str())
        .collect()
}

#[test]
fn provider_suites_run_on_the_artifact_and_never_fail_the_build() {
    if !docker_tests() {
        return;
    }
    let label = label("evidence");
    let builder = builder(sandbox_config(&label, Duration::from_secs(180)), false);
    let own = suite_file("installation-compliance-5000");
    let other = suite_file("installation-compliance-2500");
    let mut tampered = lease_suite(&own, 3);
    tampered.digest = format!("sha256:{}", "0".repeat(64));
    let mut other_hook = lease_suite(&own, 1);
    other_hook.hook = "job.beforeCancel".into();
    let suites: Vec<Suite> = [
        lease_suite(&own, 1),
        lease_suite(&other, 2),
        tampered,
        other_hook,
    ]
    .iter()
    .map(Suite::from_lease)
    .collect();
    let result = build_with_suites(&builder, &example(), &suites);
    assert_eq!(
        result.report.outcome,
        Outcome::Succeeded,
        "{:#?}",
        result.report
    );
    // The author's acceptance cases are still the only `tests`.
    assert_eq!(result.report.tests.len(), 9);
    let evidence = &result.report.evidence;
    // A suite for a hook the artifact does not guard does not run.
    assert_eq!(evidence.len(), 3, "{evidence:#?}");

    assert_eq!(evidence[0].revision, 1);
    assert_eq!(evidence[0].tests.len(), 20);
    assert!(failed(&evidence[0].tests).is_empty(), "{evidence:#?}");

    // The $2,500 suite against the $5,000 guard fails exactly where the thresholds differ, and
    // the build still succeeds.
    assert_eq!(evidence[1].revision, 2);
    assert_eq!(
        failed(&evidence[1].tests),
        [
            "commercial 250001: evidence, no approval",
            "commercial 250001: evidence, approval refused",
            "another tenant, commercial 250001: evidence, no approval",
        ]
    );

    // Fixtures that do not hash to the leased digest never run, so they never count as passed.
    assert!(evidence[2].tests.is_empty());
    assert!(codes(&result).contains(&"evidence.suite_invalid".to_owned()));

    // The report the control plane stores carries the evidence; the artifact does not change.
    let report: Value = serde_json::from_slice(&result.report_json).unwrap();
    assert_eq!(report["evidence"].as_array().unwrap().len(), 3);
    let plain = build(&builder, &example());
    assert_eq!(
        plain.artifact.as_ref().unwrap().descriptor.manifest,
        result.artifact.as_ref().unwrap().descriptor.manifest
    );
    assert!(plain.report.evidence.is_empty());
    let plain_report: Value = serde_json::from_slice(&plain.report_json).unwrap();
    assert!(plain_report.get("evidence").is_none());
    support::assert_sanitized(&result);
    assert!(containers(&label).is_empty());
}

#[test]
fn a_template_with_pinned_pages_builds_one_artifact() {
    if !docker_tests() {
        return;
    }
    let label = label("mixed");
    let builder = builder(sandbox_config(&label, Duration::from_secs(180)), true);
    let page =
        json!({ "protocol": 1, "data": {}, "root": { "type": "text", "value": "Outstanding" } });
    let page_digest = digest_bytes(&canonical_json(&page).unwrap())
        .as_str()
        .to_owned();
    let source = example();
    let mut template: Value = serde_json::from_slice(source.file("feature.json").unwrap()).unwrap();
    template["requires"]["pageSurfaces"] = json!({ "custom.page": "^1.0.0" });
    template["pages"] = json!({
        "outstanding": {
            "surface": "custom.page", "slug": "outstanding", "title": "Outstanding",
            "ui": { "path": "pages/outstanding.json", "digest": page_digest }
        }
    });
    let mixed = with_file(
        &with_file(
            &source,
            "feature.json",
            &serde_json::to_string_pretty(&template).unwrap(),
        ),
        "pages/outstanding.json",
        &serde_json::to_string_pretty(&page).unwrap(),
    );
    let result = build(&builder, &mixed);
    assert_eq!(
        result.report.outcome,
        Outcome::Succeeded,
        "{:#?}",
        result.report
    );
    assert_eq!(result.report.reproducible, Some(true));
    let artifact = result.artifact.as_ref().unwrap();
    let manifest: Value = serde_json::from_slice(&artifact.files["manifest.json"]).unwrap();
    assert_eq!(manifest["pages"], template["pages"]);
    assert_eq!(
        manifest["logic"]["job.beforeComplete"]["path"],
        "hooks/before-complete.wasm"
    );
    assert!(artifact.files.contains_key("pages/outstanding.json"));
    assert!(artifact.files.contains_key("hooks/before-complete.wasm"));

    // A page that does not match its pinned digest is refused by the runtime's verification.
    let tampered = with_file(
        &mixed,
        "pages/outstanding.json",
        r#"{"protocol":1,"data":{},"root":{"type":"text","value":"Other"}}"#,
    );
    let refused = build(&builder, &tampered);
    assert_eq!(refused.report.outcome, Outcome::Failed);
    assert!(
        codes(&refused).contains(&"manifest.contract".to_owned()),
        "{:?}",
        codes(&refused)
    );
    assert!(containers(&label).is_empty());
}
