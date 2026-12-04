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

use eachform_build_worker::report::{Outcome, StageName, StageOutcome, TestOutcome};
use eachform_protocol::{FeatureManifest, decode, digest_bytes};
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
    assert_eq!(result.report.tests.len(), 9);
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

/// A declarative bundle (ADR-0017): a built manifest with one page and no logic, as
/// `eachform plan build` writes it (pretty JSON, digests over the canonical form).
fn declarative() -> (eachform_build_worker::source::SourceBundle, String) {
    use eachform_protocol::{canonical_json, digest_bytes};
    use serde_json::json;
    let canonical_digest = |value: &serde_json::Value| {
        digest_bytes(&canonical_json(value).unwrap())
            .as_str()
            .to_owned()
    };
    let page = json!({ "protocol": 1, "data": {}, "root": { "type": "text", "value": "Hello" } });
    let manifest = json!({
        "protocol": 1,
        "id": "hello-page",
        "version": "1.0.0",
        "requires": {
            "slots": {}, "resources": {}, "actions": {}, "hooks": {}, "components": {},
            "pageSurfaces": { "custom.page": "^1.0.0" }
        },
        "permissions": ["jobs.read"],
        "ui": {},
        "logic": {},
        "pages": {
            "hello": {
                "surface": "custom.page", "slug": "hello", "title": "Hello",
                "audience": { "roles": ["supervisor"] },
                "ui": { "path": "pages/hello.json", "digest": canonical_digest(&page) }
            }
        }
    });
    let files = [
        (
            "manifest.json",
            serde_json::to_vec_pretty(&manifest).unwrap(),
        ),
        (
            "pages/hello.json",
            serde_json::to_vec_pretty(&page).unwrap(),
        ),
        ("README.md", b"# Hello\n".to_vec()),
    ]
    .into_iter()
    .map(|(path, bytes)| (path.to_owned(), bytes))
    .collect();
    (
        eachform_build_worker::source::SourceBundle::new("hello-page", files),
        canonical_digest(&manifest),
    )
}

#[test]
fn a_declarative_bundle_passes_through_with_its_manifest_digest() {
    if !docker_tests() {
        return;
    }
    let label = label("declarative");
    let builder = builder(sandbox_config(&label, Duration::from_secs(180)), true);
    let (source, manifest_digest) = declarative();
    let result = build(&builder, &source);
    assert_eq!(
        result.report.outcome,
        Outcome::Succeeded,
        "{:#?}",
        result.report
    );
    // Nothing to compile: no container ran, so nothing to compare either.
    assert_eq!(result.report.reproducible, None);
    assert!(codes(&result).contains(&"manifest.declarative".to_owned()));
    let artifact = result.artifact.as_ref().unwrap();
    // The artifact's manifest is the pushed one: same canonical digest, recorded in the
    // descriptor that the publisher approves.
    assert_eq!(artifact.descriptor.manifest.digest, manifest_digest);
    assert_eq!(
        digest_bytes(&artifact.files["manifest.json"]).as_str(),
        manifest_digest
    );
    let paths: Vec<_> = artifact
        .descriptor
        .files
        .keys()
        .map(String::as_str)
        .collect();
    assert_eq!(paths, ["manifest.json", "pages/hello.json"]);
    assert!(containers(&label).is_empty());

    // A pinned file that does not match its digest is refused by the runtime's verification.
    let tampered = support::with_file(
        &source,
        "pages/hello.json",
        r#"{"protocol":1,"data":{},"root":{"type":"text","value":"Bye"}}"#,
    );
    let refused = build(&builder, &tampered);
    assert_eq!(refused.report.outcome, Outcome::Failed);
    assert!(refused.artifact.is_none());
    assert!(
        codes(&refused).contains(&"manifest.contract".to_owned()),
        "{:?}",
        codes(&refused)
    );
}
