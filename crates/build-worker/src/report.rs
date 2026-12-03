//! The build's outputs on the wire (phase 3 shared contracts §3, tentative until P3-P's canonical
//! types land): the build report and the unsigned artifact descriptor.

use std::collections::BTreeMap;

use adaptive_protocol::{canonical_json, digest_bytes};
use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::diag::Diagnostic;

/// `succeeded` or `failed`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Outcome {
    /// Every stage passed.
    Succeeded,
    /// A stage failed; there is no artifact.
    Failed,
}

/// The outcome of one stage (`skipped` when an earlier stage failed).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum StageOutcome {
    /// Passed.
    Succeeded,
    /// Failed.
    Failed,
    /// Not run.
    Skipped,
}

/// One pipeline stage: `validate` (source, template, contract), `compile` (container build,
/// WASM verification, reproducibility rebuild) or `test` (acceptance fixtures).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Stage {
    /// Stage name.
    pub name: String,
    /// How it ended.
    pub outcome: StageOutcome,
    /// Wall-clock time in milliseconds.
    pub duration_ms: u64,
}

/// `passed` or `failed`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum TestOutcome {
    /// Matched the expectation.
    Passed,
    /// Did not.
    Failed,
}

/// One acceptance case.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct TestResult {
    /// The case's name (sanitized).
    pub name: String,
    /// Whether it passed.
    pub outcome: TestOutcome,
    /// What the fixture expected.
    pub expected: Value,
    /// What happened.
    pub actual: Value,
}

/// The build report (a blob, not signed separately).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct BuildReport {
    /// Protocol major version (1).
    pub protocol: u32,
    /// Overall outcome.
    pub outcome: Outcome,
    /// Stages in order.
    pub stages: Vec<Stage>,
    /// Bounded, sanitized diagnostics.
    pub diagnostics: Vec<Diagnostic>,
    /// Acceptance results.
    pub tests: Vec<TestResult>,
    /// Whether a second build in a fresh container gave identical modules; `None` (`null`) when
    /// not checked.
    pub reproducible: Option<bool>,
}

/// `{ digest, size }` of a blob.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct BlobRef {
    /// `sha256:<hex>` of the raw bytes.
    pub digest: String,
    /// Size in bytes.
    pub size: u64,
}

impl BlobRef {
    /// The ref of `bytes`.
    #[must_use]
    pub fn of(bytes: &[u8]) -> Self {
        Self {
            digest: digest_bytes(bytes).as_str().to_owned(),
            size: bytes.len() as u64,
        }
    }
}

/// The manifest's entry in the descriptor.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ManifestRef {
    /// `manifest.json`.
    pub path: String,
    /// Digest of the manifest bytes (canonical JSON, so also its object digest).
    pub digest: String,
    /// Size in bytes.
    pub size: u64,
}

/// `{ digest }`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct DigestRef {
    /// `sha256:<hex>`.
    pub digest: String,
}

/// The toolchain a build used.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ToolchainRef {
    /// extism-js version.
    #[serde(rename = "extism-js")]
    pub extism_js: String,
    /// Binaryen version.
    pub binaryen: String,
    /// Digest of the guest SDK baked into the image.
    #[serde(rename = "guest-sdk")]
    pub guest_sdk: String,
    /// Build image id.
    pub image: String,
}

/// Provenance of the build.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct BuildRef {
    /// The build run (a UUIDv7).
    pub build_run_id: String,
    /// The build report blob.
    pub report: BlobRef,
    /// Toolchain versions and the image id.
    pub toolchain: ToolchainRef,
}

/// The artifact descriptor (`adaptive/artifact` payload). Its object digest (sha256 of its
/// canonical JSON) is the artifact digest installations reference.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ArtifactDescriptor {
    /// Protocol major version (1).
    pub protocol: u32,
    /// App slug.
    pub app: String,
    /// Feature id.
    pub feature: String,
    /// Feature version (from the manifest).
    pub version: String,
    /// The manifest.
    pub manifest: ManifestRef,
    /// Every artifact file (including `manifest.json`), by path.
    pub files: BTreeMap<String, BlobRef>,
    /// The source bundle built.
    pub source: DigestRef,
    /// The contract snapshot built against.
    pub contract: DigestRef,
    /// Provenance.
    pub build: BuildRef,
}

impl ArtifactDescriptor {
    /// Canonical JSON bytes.
    ///
    /// # Errors
    ///
    /// Only if canonicalization fails (it cannot for this type).
    pub fn canonical(&self) -> Result<Vec<u8>, String> {
        canonical_json(self).map_err(|e| e.to_string())
    }

    /// The artifact digest: the object digest of the descriptor.
    ///
    /// # Errors
    ///
    /// See [`ArtifactDescriptor::canonical`].
    pub fn digest(&self) -> Result<String, String> {
        Ok(digest_bytes(&self.canonical()?).as_str().to_owned())
    }
}
