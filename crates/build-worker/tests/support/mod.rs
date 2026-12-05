//! Shared helpers for the build-worker tests.
//!
//! Tests that start containers need Docker and the build image (`mise run build-worker:image`).
//! They run only when `EACHFORM_BUILD_WORKER_DOCKER_TESTS=1` (`mise run build-worker:test` sets
//! it); otherwise they print why and pass without doing anything.
#![allow(
    dead_code,
    unreachable_pub,
    clippy::expect_used,
    clippy::panic,
    clippy::print_stderr,
    clippy::unwrap_used,
    reason = "test helpers; each test binary uses a different subset"
)]

use std::collections::BTreeMap;
use std::path::PathBuf;
use std::process::Command;
use std::time::Duration;

use eachform_build_worker::pipeline::{BuildInput, BuildResult, Builder, BuilderConfig};
use eachform_build_worker::sandbox::{CONTAINER_LABEL, SandboxConfig};
use eachform_build_worker::source::SourceBundle;

/// Ceiling for "finished, not hung" (policy: `docs/testing.md`, "How we test timing"): far above what
/// any bounded step here takes on an idle machine, so machine load never reaches it, while a hang
/// still fails with a message. Tests wait on explicit signals (a build started, a loop finished),
/// not on fixed sleeps.
pub const NOT_HUNG: Duration = Duration::from_secs(30);

/// Whether the Docker-backed tests should run.
#[must_use]
pub fn docker_tests() -> bool {
    if std::env::var("EACHFORM_BUILD_WORKER_DOCKER_TESTS").as_deref() == Ok("1") {
        true
    } else {
        eprintln!(
            "skipped: set EACHFORM_BUILD_WORKER_DOCKER_TESTS=1 (mise run build-worker:test) to run \
             the Docker-backed build-worker tests"
        );
        false
    }
}

/// The repository root.
#[must_use]
pub fn repo() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../..")
}

/// The reference app's contract bundle.
#[must_use]
pub fn contract() -> Vec<u8> {
    std::fs::read(
        repo().join("apps/reference-field-service/eachform/contracts/fieldservice.contract.json"),
    )
    .unwrap()
}

/// The installation-compliance example, packed as `eachform feature push` would.
#[must_use]
pub fn example() -> SourceBundle {
    SourceBundle::from_dir(&repo().join("examples/features/installation-compliance")).unwrap()
}

/// `source` with `path` set to `text` (added or replaced).
#[must_use]
pub fn with_file(source: &SourceBundle, path: &str, text: &str) -> SourceBundle {
    let mut files = source.files().clone();
    files.insert(path.to_owned(), text.as_bytes().to_vec());
    SourceBundle::new(source.feature(), files)
}

/// `source` without `path`.
#[must_use]
pub fn without_file(source: &SourceBundle, path: &str) -> SourceBundle {
    let mut files: BTreeMap<String, Vec<u8>> = source.files().clone();
    files.remove(path);
    SourceBundle::new(source.feature(), files)
}

/// A unique container label value for one test.
#[must_use]
pub fn label(test: &str) -> String {
    format!("p3b-test-{test}-{}", std::process::id())
}

/// Sandbox settings for tests: the dev image, the given label and wall-clock limit.
#[must_use]
pub fn sandbox_config(label: &str, timeout: Duration) -> SandboxConfig {
    SandboxConfig {
        label: label.to_owned(),
        timeout,
        ..SandboxConfig::default()
    }
}

/// A builder for tests (probe: this crate's binary).
#[must_use]
pub fn builder(config: SandboxConfig, check_reproducibility: bool) -> Builder {
    Builder::new(BuilderConfig {
        sandbox: config,
        probe_program: Some(PathBuf::from(env!("CARGO_BIN_EXE_eachform-build-worker"))),
        check_reproducibility,
    })
    .unwrap()
}

/// Builds `source` against the reference contract.
#[must_use]
pub fn build(builder: &Builder, source: &SourceBundle) -> BuildResult {
    build_with_suites(builder, source, &[])
}

/// Builds `source` against the reference contract, running `suites` as provider suites.
#[must_use]
pub fn build_with_suites(
    builder: &Builder,
    source: &SourceBundle,
    suites: &[eachform_build_worker::evidence::Suite],
) -> BuildResult {
    let contract = contract();
    builder.build(&BuildInput {
        source,
        contract: &contract,
        app: Some("fieldservice"),
        build_run_id: "019ae3f0-0000-7000-8000-000000000001",
        cancel: None,
        suites,
    })
}

/// Containers (running or not) carrying the test's label.
#[must_use]
pub fn containers(label: &str) -> Vec<String> {
    let output = Command::new("docker")
        .args([
            "ps",
            "-aq",
            "--filter",
            &format!("label={CONTAINER_LABEL}={label}"),
        ])
        .output()
        .unwrap();
    assert!(output.status.success(), "docker ps failed");
    String::from_utf8(output.stdout)
        .unwrap()
        .split_whitespace()
        .map(str::to_owned)
        .collect()
}

/// Diagnostic codes of a result.
#[must_use]
pub fn codes(result: &BuildResult) -> Vec<String> {
    result
        .report
        .diagnostics
        .iter()
        .map(|d| d.code.clone())
        .collect()
}

/// Asserts that the report never quotes a host path or a value of the test's environment.
pub fn assert_sanitized(result: &BuildResult) {
    let report = String::from_utf8(result.report_json.clone()).unwrap();
    let tmp = std::env::temp_dir();
    let home = std::env::var("HOME").unwrap_or_default();
    for needle in [
        tmp.to_str().unwrap_or("/tmp"),
        "/tmp/",
        "p3b-",
        "/home/",
        "/opt/eachform",
    ] {
        assert!(
            !report.contains(needle),
            "report quotes `{needle}`: {report}"
        );
    }
    if home.len() > 1 {
        assert!(!report.contains(&home), "report quotes $HOME: {report}");
    }
    assert!(
        !report.contains(env!("CARGO_MANIFEST_DIR")),
        "report quotes the checkout: {report}"
    );
}
