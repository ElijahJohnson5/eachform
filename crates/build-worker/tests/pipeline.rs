//! End-to-end builds of the installation-compliance example in real build containers
//! (Docker-backed; see `support::docker_tests`).

#![allow(
    clippy::expect_used,
    clippy::panic,
    clippy::print_stderr,
    clippy::unwrap_used,
    reason = "test code: helpers outside #[test] functions too"
)]

mod support;

use std::time::Duration;

use adaptive_build_worker::report::{Outcome, StageName, StageOutcome, TestOutcome};
use adaptive_protocol::{FeatureManifest, decode, digest_bytes};
use support::{build, builder, codes, containers, docker_tests, example, label, sandbox_config};

#[test]
fn the_example_builds_reproducibly_into_a_verified_artifact() {
    if !docker_tests() {
        return;
    }
    let label = label("example");
    let builder = builder(sandbox_config(&label, Duration::from_secs(180)), true);
    let result = build(&builder, &example());
    assert_eq!(
        result.report.outcome,
        Outcome::Succeeded,
        "{:#?}",
        result.report
    );
    assert!(!result.retryable);
    let stages: Vec<_> = result
        .report
        .stages
        .iter()
        .map(|s| (s.name, s.outcome))
        .collect();
    assert_eq!(
        stages,
        [
            (StageName::Validate, StageOutcome::Succeeded),
            (StageName::Compile, StageOutcome::Succeeded),
            (StageName::Test, StageOutcome::Succeeded)
        ]
    );
    // Two fresh containers built bit-identical modules.
    assert_eq!(
        result.report.reproducible,
        Some(true),
        "{:#?}",
        result.report.diagnostics
    );
    assert_eq!(result.report.tests.len(), 8);
    assert!(
        result
            .report
            .tests
            .iter()
            .all(|t| t.outcome == TestOutcome::Passed)
    );

    let artifact = result.artifact.as_ref().unwrap();
    let descriptor = &artifact.descriptor;
    assert_eq!(descriptor.app, "fieldservice");
    assert_eq!(descriptor.feature, "installation-compliance");
    assert_eq!(descriptor.version, "1.1.0");
    assert_eq!(descriptor.source.digest, example().digest().unwrap());
    assert_eq!(descriptor.build.toolchain["extism-js"], "1.7.0");
    assert_eq!(descriptor.build.toolchain["binaryen"], "133");
    assert!(descriptor.build.toolchain["image"].starts_with("sha256:"));
    assert_eq!(
        descriptor.build.report.digest,
        digest_bytes(&result.report_json).as_str()
    );
    assert_eq!(
        artifact.digest,
        digest_bytes(&artifact.descriptor_json).as_str()
    );
    let paths: Vec<_> = descriptor.files.keys().map(String::as_str).collect();
    assert_eq!(
        paths,
        [
            "hooks/before-complete.wasm",
            "manifest.json",
            "storage.json",
            "tests/acceptance.json",
            "ui/inspection-panel.json"
        ]
    );
    // Every descriptor entry is the file's raw digest and size.
    for (path, entry) in &descriptor.files {
        let bytes = &artifact.files[path];
        assert_eq!(entry.digest, digest_bytes(bytes).as_str(), "{path}");
        assert_eq!(entry.size, bytes.len() as u64, "{path}");
    }
    // The manifest is a protocol feature-manifest pinning the built files.
    let manifest: FeatureManifest = decode(&artifact.files["manifest.json"]).unwrap();
    assert_eq!(
        manifest.logic["job.beforeComplete"].digest,
        descriptor.files["hooks/before-complete.wasm"].digest
    );
    assert_eq!(
        manifest.tests.as_ref().map(|t| t.path.as_str()),
        Some("tests/acceptance.json")
    );
    assert!(containers(&label).is_empty());

    // An independent build gives the same manifest (so the same modules), a different run.
    let again = build(&builder, &example());
    let second = again.artifact.as_ref().unwrap();
    assert_eq!(second.descriptor.manifest, descriptor.manifest);
    assert_eq!(second.descriptor.files, descriptor.files);
}

#[test]
fn failing_acceptance_cases_fail_the_build() {
    if !docker_tests() {
        return;
    }
    let label = label("acceptance");
    let builder = builder(sandbox_config(&label, Duration::from_secs(180)), false);
    let fixtures = r#"{"protocol":1,"guards":[
        {"name":"wrong expectation","hook":"job.beforeComplete",
         "input":{"job":{"id":"j","kind":"standard","valueCents":1,"status":"open"},
                  "evidence":{"verifiedPhotoRefs":[],"checklistComplete":false,"supervisorApproval":null}},
         "expect":{"allowed":false}},
        {"name":"input outside the schema","hook":"job.beforeComplete",
         "input":{"job":{"id":"j"}},"expect":{"allowed":true}},
        {"name":"unknown hook","hook":"job.other","input":{},"expect":{"allowed":true}}],
      "ui":[{"name":"wrong panel","slot":"job.details.sidebar","slotContext":{"jobId":"j"},
             "expect":{"panel":"other"}}]}"#;
    let source = support::with_file(&example(), "tests/acceptance.json", fixtures);
    let result = build(&builder, &source);
    assert_eq!(result.report.outcome, Outcome::Failed);
    assert!(result.artifact.is_none());
    assert!(codes(&result).contains(&"tests.failed".to_owned()));
    assert_eq!(result.report.tests.len(), 4);
    assert!(
        result
            .report
            .tests
            .iter()
            .all(|t| t.outcome == TestOutcome::Failed)
    );
    assert_eq!(
        result.report.tests[0].actual.as_ref().unwrap()["allowed"],
        true
    );
    assert!(
        result.report.tests[1].actual.as_ref().unwrap()["error"]
            .as_str()
            .unwrap()
            .contains("input schema")
    );
    assert_eq!(result.report.stages[2].outcome, StageOutcome::Failed);
    support::assert_sanitized(&result);
    assert!(containers(&label).is_empty());
}
