//! Phase 3 build-side documents: source bundles, artifact descriptors and build reports.
//!
//! Like [`crate::types`], these are the ergonomic view after the schema and semantic stages ran
//! (see [`crate::decode`]); the conformance tests require every valid fixture to re-serialize to
//! the same canonical bytes.

use std::collections::BTreeMap;

use serde::{Deserialize, Deserializer, Serialize};
use serde_json::Value;

use crate::documents::Document;
use crate::types::WireDocument;

/// A feature's source as pushed for a draft revision (`source-bundle`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SourceBundle {
    /// Protocol major version (1).
    pub protocol: u32,
    /// Feature id.
    pub feature: String,
    /// Relative path → padded standard base64 of the file's bytes.
    pub files: BTreeMap<String, String>,
}

impl WireDocument for SourceBundle {
    const DOCUMENT: Document = Document::SourceBundle;
}

impl SourceBundle {
    /// The decoded bytes of `path`, if the bundle has that file.
    ///
    /// A decoded bundle always decodes (the semantic stage checked every file).
    #[must_use]
    pub fn file(&self, path: &str) -> Option<Vec<u8>> {
        self.files
            .get(path)
            .and_then(|text| crate::encoding::base64_decode(text))
    }
}

/// A content-addressed blob: digest of its raw bytes and its size.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct BlobRef {
    /// `sha256:` digest of the raw bytes.
    pub digest: String,
    /// Size in bytes.
    pub size: u64,
}

/// A reference to an immutable object by digest.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct DigestRef {
    /// `sha256:` digest.
    pub digest: String,
}

/// The built manifest file of an artifact.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ManifestRef {
    /// Path among the artifact's files.
    pub path: String,
    /// `sha256:` digest of the file's bytes.
    pub digest: String,
    /// Size in bytes.
    pub size: u64,
}

/// One built feature artifact, payload type `eachform/artifact` (`artifact-descriptor`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ArtifactDescriptor {
    /// Protocol major version (1).
    pub protocol: u32,
    /// Application slug.
    pub app: String,
    /// Feature id.
    pub feature: String,
    /// Feature version (semver).
    pub version: String,
    /// The built `feature-manifest` among `files`.
    pub manifest: ManifestRef,
    /// Every file by path relative to the artifact root.
    pub files: BTreeMap<String, BlobRef>,
    /// Source bundle it was built from.
    pub source: DigestRef,
    /// Contract snapshot it was built against.
    pub contract: DigestRef,
    /// Build provenance.
    pub build: BuildProvenance,
}

impl WireDocument for ArtifactDescriptor {
    const DOCUMENT: Document = Document::ArtifactDescriptor;
}

/// How an artifact was built.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct BuildProvenance {
    /// Build run id.
    pub build_run_id: String,
    /// The build report blob (its canonical bytes).
    pub report: BlobRef,
    /// Tool name → version or digest.
    pub toolchain: BTreeMap<String, String>,
}

/// What one build run did (`build-report`).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct BuildReport {
    /// Protocol major version (1).
    pub protocol: u32,
    /// Overall outcome.
    pub outcome: BuildOutcome,
    /// Stages in the order they ran.
    pub stages: Vec<BuildStage>,
    /// Diagnostics (sanitized plain text).
    pub diagnostics: Vec<Diagnostic>,
    /// Acceptance test results.
    pub tests: Vec<TestResult>,
    /// Whether a rebuild produced identical output; `None` when not checked.
    pub reproducible: Option<bool>,
    /// Results of the provider suites the lease carried (ADR-0026); absent when none ran.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub evidence: Vec<SuiteEvidence>,
}

/// The results of one provider suite in a build report (ADR-0026).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SuiteEvidence {
    /// The guarded hook.
    pub hook: String,
    /// The suite revision the lease named.
    pub revision: u32,
    /// The suite digest the lease named.
    pub digest: String,
    /// One result per case, in the suite's order.
    pub tests: Vec<TestResult>,
}

impl WireDocument for BuildReport {
    const DOCUMENT: Document = Document::BuildReport;
}

/// Outcome of a build.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum BuildOutcome {
    /// Every stage succeeded (or was skipped) and every test passed.
    Succeeded,
    /// Something failed.
    Failed,
}

/// One build stage.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct BuildStage {
    /// Stage name.
    pub name: StageName,
    /// Stage outcome.
    pub outcome: StageOutcome,
    /// Wall-clock duration in milliseconds.
    pub duration_ms: u64,
}

/// Name of a build stage.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum StageName {
    /// Static validation of the source.
    Validate,
    /// Compilation of guards and bundling.
    Compile,
    /// Acceptance fixtures in the sandbox.
    Test,
}

/// Outcome of a build stage.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum StageOutcome {
    /// The stage succeeded.
    Succeeded,
    /// The stage failed.
    Failed,
    /// The stage did not run.
    Skipped,
}

/// One diagnostic.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Diagnostic {
    /// Severity.
    pub severity: Severity,
    /// Source file, when known.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub file: Option<String>,
    /// 1-based line, when known.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub line: Option<u32>,
    /// 1-based column, when known.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub column: Option<u32>,
    /// Machine-readable code.
    pub code: String,
    /// Plain-text message.
    pub message: String,
}

/// Severity of a diagnostic.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Severity {
    /// Fails the build.
    Error,
    /// Does not fail the build.
    Warning,
    /// Informational.
    Info,
}

/// One acceptance test result.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct TestResult {
    /// Test name.
    pub name: String,
    /// Outcome.
    pub outcome: TestOutcome,
    /// Expected result (`Some(Value::Null)` for a JSON `null`).
    #[serde(
        default,
        deserialize_with = "present",
        skip_serializing_if = "Option::is_none"
    )]
    pub expected: Option<Value>,
    /// Actual result (`Some(Value::Null)` for a JSON `null`).
    #[serde(
        default,
        deserialize_with = "present",
        skip_serializing_if = "Option::is_none"
    )]
    pub actual: Option<Value>,
}

/// Outcome of an acceptance test.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum TestOutcome {
    /// Passed.
    Passed,
    /// Failed.
    Failed,
}

/// A member that is present is `Some`, even when its value is `null`.
fn present<'de, D: Deserializer<'de>>(deserializer: D) -> Result<Option<Value>, D::Error> {
    Value::deserialize(deserializer).map(Some)
}
