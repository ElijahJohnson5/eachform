//! The build pipeline: source bundle + contract → artifact files, descriptor and report.
//!
//! | Stage      | What                                                                                     |
//! | ---------- | ---------------------------------------------------------------------------------------- |
//! | `validate` | Source bundle rules ([`crate::source`]); the manifest template ([`crate::template`]) or, for a declarative bundle, its built manifest ([`crate::declared`], passed through unchanged); the contract decodes; every JSON file parses strictly; the fixtures decode; then the provisional artifact (manifest, UI trees, storage) passes the runtime's own bundle verification against the contract, without guards. Nothing has run yet. |
//! | `compile`  | The guards compile in a fresh build container ([`crate::sandbox`]); the output is collected strictly; the final artifact (with modules) passes the runtime's verification again, now loading every module through `SandboxEngine::load` (shape and compile budget). With the reproducibility check, a second container builds the same source and the module digests are compared. |
//! | `test`     | The acceptance fixtures run against the verified artifact in the runtime sandbox ([`crate::acceptance`]). Then the lease's provider suites run on the same artifact ([`crate::evidence`]): reported as `evidence`, never failing the build. |
//!
//! Untrusted source never runs on the host: only the build container executes the guest
//! toolchain (and the guard's top-level code, which Wizer runs at build time). The host side only
//! parses data and runs the built modules in the runtime's hardened sandbox.

mod compile;
mod finish;
mod stages;

use std::collections::BTreeMap;
use std::path::PathBuf;
use std::sync::atomic::AtomicBool;
use std::time::{Duration, Instant};

use eachform_protocol::{ContractBundle, SuiteEvidence};
use eachform_runtime::sandbox::{CompileBudget, EngineConfig, SandboxEngine};
use jsonschema::Validator;

use crate::acceptance::Fixtures;
use crate::declared::{self, Declared};
use crate::diag::Diagnostic;
use crate::evidence::{self, Suite};
use crate::report::{ArtifactDescriptor, BuildReport, Stage, StageName, StageOutcome, TestResult};
use crate::sandbox::{BuildSandbox, SandboxConfig, SandboxError};
use crate::source::SourceBundle;
use crate::template::{FileDigests, GuardSource, Template};
use finish::{finish, report_of};
use stages::{test, validate};

/// The artifact's manifest file.
pub const MANIFEST_FILE: &str = "manifest.json";

/// Settings of a [`Builder`].
#[derive(Debug, Clone)]
pub struct BuilderConfig {
    /// The build container.
    pub sandbox: SandboxConfig,
    /// The binary that serves the runtime's compile-budget probe (`__compile-probe`); the
    /// `eachform-build-worker` binary itself in production.
    pub probe_program: Option<PathBuf>,
    /// Build twice in fresh containers and compare module digests.
    pub check_reproducibility: bool,
}

/// What to build.
#[derive(Debug, Clone, Copy)]
pub struct BuildInput<'a> {
    /// The source bundle (decoded, not yet checked).
    pub source: &'a SourceBundle,
    /// The contract bundle document to build against.
    pub contract: &'a [u8],
    /// App slug for the descriptor (default: the contract's `appId`).
    pub app: Option<&'a str>,
    /// Build run id (a UUIDv7 from the control plane).
    pub build_run_id: &'a str,
    /// Set to stop the build early (its container is killed; the result is retryable).
    pub cancel: Option<&'a AtomicBool>,
    /// The provider's suites from the lease (ADR-0026); none for a local build without `--suite`.
    pub suites: &'a [Suite],
}

/// A built artifact.
#[derive(Debug, Clone)]
pub struct Artifact {
    /// The descriptor.
    pub descriptor: ArtifactDescriptor,
    /// Its canonical JSON.
    pub descriptor_json: Vec<u8>,
    /// The artifact digest (object digest of the descriptor).
    pub digest: String,
    /// Every artifact file by path (`manifest.json`, UI trees, storage, modules, fixtures).
    pub files: BTreeMap<String, Vec<u8>>,
}

/// The result of one build.
#[derive(Debug, Clone)]
pub struct BuildResult {
    /// The report.
    pub report: BuildReport,
    /// Its canonical JSON (the report blob).
    pub report_json: Vec<u8>,
    /// The artifact, when the build succeeded.
    pub artifact: Option<Artifact>,
    /// The failure was the worker's or Docker's, not the source's: retry elsewhere rather than
    /// recording a failed build.
    pub retryable: bool,
}

/// Builds artifacts. Holds the resolved build image and the runtime sandbox engine.
#[derive(Debug)]
pub struct Builder {
    sandbox: BuildSandbox,
    engine: SandboxEngine,
    check_reproducibility: bool,
}

/// One container build: the modules by artifact path, or why the source failed to build.
type Compiled = Result<BTreeMap<String, Vec<u8>>, Vec<Diagnostic>>;

/// How the artifact's manifest comes about.
enum Recipe {
    /// Built from a `feature.json` template, guards compiled.
    Template(Template),
    /// A declarative bundle's `manifest.json`, passed through unchanged (ADR-0017).
    Declared(Declared),
}

impl Recipe {
    fn parse(source: &SourceBundle) -> Result<Self, Vec<Diagnostic>> {
        if source.file(MANIFEST_FILE).is_some() {
            Declared::parse(source).map(Self::Declared)
        } else {
            Template::parse(source).map(Self::Template)
        }
    }

    fn guards(&self) -> &BTreeMap<String, GuardSource> {
        match self {
            Self::Template(template) => template.guards(),
            Self::Declared(_) => &declared::NO_GUARDS,
        }
    }

    fn json_files(&self) -> Vec<String> {
        match self {
            Self::Template(template) => template.json_files(),
            Self::Declared(declared) => declared.json_files(),
        }
    }

    /// The manifest for files with `digests`: a template's is built from them; a declarative
    /// bundle's is the one it pins, and verification then checks the files against it.
    fn manifest(&self, digests: &FileDigests) -> serde_json::Value {
        match self {
            Self::Template(template) => template.manifest(digests),
            Self::Declared(declared) => declared.manifest().clone(),
        }
    }

    fn version(&self) -> &str {
        match self {
            Self::Template(template) => template.version(),
            Self::Declared(declared) => declared.version(),
        }
    }
}

/// Everything the `validate` stage established.
struct Validated {
    template: Recipe,
    contract: ContractBundle,
    contract_digest: String,
    schemas: BTreeMap<String, Validator>,
    /// Canonical JSON files of the artifact (UI trees, storage, fixtures).
    json_files: BTreeMap<String, Vec<u8>>,
    fixtures: Option<Fixtures>,
}

/// Accumulates stages and diagnostics.
#[derive(Default, Clone)]
struct Run {
    stages: Vec<Stage>,
    diagnostics: Vec<Diagnostic>,
    tests: Vec<TestResult>,
    evidence: Vec<SuiteEvidence>,
    reproducible: Option<bool>,
    retryable: bool,
}

impl Run {
    fn stage(&mut self, name: StageName, ok: bool, started: Instant) {
        self.stages.push(Stage {
            name,
            outcome: if ok {
                StageOutcome::Succeeded
            } else {
                StageOutcome::Failed
            },
            duration_ms: millis(started.elapsed()),
        });
    }

    fn skip(&mut self, names: &[StageName]) {
        for &name in names {
            self.stages.push(Stage {
                name,
                outcome: StageOutcome::Skipped,
                duration_ms: 0,
            });
        }
    }

    fn infrastructure(&mut self, error: &SandboxError) {
        self.retryable = true;
        self.diagnostics.push(Diagnostic::error(
            "internal.sandbox",
            format!("the build environment failed: {error}"),
        ));
    }
}

fn millis(duration: Duration) -> u64 {
    u64::try_from(duration.as_millis()).unwrap_or(u64::MAX)
}

impl Builder {
    /// Resolves the build image and starts the runtime sandbox engine.
    ///
    /// # Errors
    ///
    /// The build image or Docker is unavailable, or the engine cannot start.
    pub fn new(config: BuilderConfig) -> Result<Self, String> {
        let sandbox = BuildSandbox::new(config.sandbox).map_err(|e| e.to_string())?;
        let engine = SandboxEngine::new(EngineConfig {
            compile: CompileBudget {
                probe_program: config.probe_program,
                ..CompileBudget::default()
            },
            ..EngineConfig::default()
        })
        .map_err(|e| format!("sandbox engine: {e}"))?;
        Ok(Self {
            sandbox,
            engine,
            check_reproducibility: config.check_reproducibility,
        })
    }

    /// The build container sandbox.
    #[must_use]
    pub fn sandbox(&self) -> &BuildSandbox {
        &self.sandbox
    }

    /// Runs the pipeline. Never panics on untrusted input; every problem ends up in the report.
    #[must_use]
    pub fn build(&self, input: &BuildInput<'_>) -> BuildResult {
        let mut run = Run::default();

        let started = Instant::now();
        let validated = validate(input, &mut run);
        run.stage(StageName::Validate, validated.is_some(), started);
        let Some(validated) = validated else {
            run.skip(&[StageName::Compile, StageName::Test]);
            return finish(run, None, input, self);
        };

        let started = Instant::now();
        let compiled = self.compile(input.source, &validated, input.cancel, &mut run);
        run.stage(StageName::Compile, compiled.is_some(), started);
        let Some((files, feature)) = compiled else {
            run.skip(&[StageName::Test]);
            return finish(run, None, input, self);
        };

        let started = Instant::now();
        let tested = test(&validated, &feature, &mut run);
        if tested {
            let guarded: Vec<&str> = validated
                .template
                .guards()
                .keys()
                .map(String::as_str)
                .collect();
            run.evidence = evidence::run(
                input.suites,
                &guarded,
                &feature,
                &validated.contract,
                &validated.schemas,
                &mut run.diagnostics,
            );
        }
        run.stage(StageName::Test, tested, started);
        let built = tested.then_some((files, validated));
        finish(run, built, input, self)
    }
}

/// The result of a build refused before it started (e.g. a lease whose source bundle does not
/// decode): `validate` failed with `diagnostics`, nothing else ran.
#[must_use]
pub fn rejected(diagnostics: Vec<Diagnostic>) -> BuildResult {
    let mut run = Run {
        diagnostics,
        ..Run::default()
    };
    run.stage(StageName::Validate, false, Instant::now());
    run.skip(&[StageName::Compile, StageName::Test]);
    let (report, report_json) = report_of(run, false);
    BuildResult {
        report,
        report_json,
        artifact: None,
        retryable: false,
    }
}
