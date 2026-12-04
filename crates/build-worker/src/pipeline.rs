//! The build pipeline: source bundle + contract → artifact files, descriptor and report.
//!
//! | Stage      | What                                                                                     |
//! | ---------- | ---------------------------------------------------------------------------------------- |
//! | `validate` | Source bundle rules ([`crate::source`]); the manifest template ([`crate::template`]) or, for a declarative bundle, its built manifest ([`crate::declared`], passed through unchanged); the contract decodes; every JSON file parses strictly; the fixtures decode; then the provisional artifact (manifest, UI trees, storage) passes the runtime's own bundle verification against the contract, without guards. Nothing has run yet. |
//! | `compile`  | The guards compile in a fresh build container ([`crate::sandbox`]); the output is collected strictly; the final artifact (with modules) passes the runtime's verification again, now loading every module through `SandboxEngine::load` (shape and compile budget). With the reproducibility check, a second container builds the same source and the module digests are compared. |
//! | `test`     | The acceptance fixtures run against the verified artifact in the runtime sandbox ([`crate::acceptance`]). |
//!
//! Untrusted source never runs on the host: only the build container executes the guest
//! toolchain (and the guard's top-level code, which Wizer runs at build time). The host side only
//! parses data and runs the built modules in the runtime's hardened sandbox.

use std::collections::{BTreeMap, BTreeSet};
use std::path::PathBuf;
use std::sync::atomic::AtomicBool;
use std::time::{Duration, Instant};

use eachform_protocol::{
    ContractBundle, Document, canonical_json, check_limits, decode, digest_bytes, parse_strict,
};
use eachform_runtime::installations::{LoadedFeature, contract_schemas, verify_feature_bundle};
use eachform_runtime::sandbox::{CompileBudget, EngineConfig, SandboxEngine};
use jsonschema::Validator;

use crate::acceptance::{self, Fixtures};
use crate::declared::{self, Declared};
use crate::diag::{self, Diagnostic, Severity};
use crate::report::{
    self, ArtifactDescriptor, BuildProvenance, BuildReport, DigestRef, ManifestRef, Outcome, Stage,
    StageName, StageOutcome, TestOutcome, TestResult,
};
use crate::sandbox::{
    BuildSandbox, Exit, Mounts, OutputDir, OutputLimits, RunOutput, RunSpec, SandboxConfig,
    SandboxError, collect_output,
};
use crate::source::{ACCEPTANCE_FILE, PAGES_DIR, SourceBundle, UI_DIR, write_tree};
use crate::template::{FileDigests, GuardSource, Template};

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
        run.stage(StageName::Test, tested, started);
        let built = tested.then_some((files, validated));
        finish(run, built, input, self)
    }

    /// Compiles the guards in the container, then assembles and verifies the artifact.
    fn compile(
        &self,
        source: &SourceBundle,
        validated: &Validated,
        cancel: Option<&AtomicBool>,
        run: &mut Run,
    ) -> Option<(BTreeMap<String, Vec<u8>>, LoadedFeature)> {
        let guards = validated.template.guards();
        let modules = if guards.is_empty() {
            BTreeMap::new()
        } else {
            let source_dir = match materialize(source) {
                Ok(dir) => dir,
                Err(error) => {
                    run.infrastructure(&error);
                    return None;
                }
            };
            let compile_once = || self.compile_in_container(source_dir.path(), validated, cancel);
            let (first, second) = if self.check_reproducibility {
                std::thread::scope(|scope| {
                    let rebuild = scope.spawn(compile_once);
                    let first = compile_once();
                    (first, rebuild.join().ok())
                })
            } else {
                (compile_once(), None)
            };
            let modules = match first {
                Ok(Ok(modules)) => modules,
                Ok(Err(diagnostics)) => {
                    run.diagnostics.extend(diagnostics);
                    return None;
                }
                Err(error) => {
                    run.infrastructure(&error);
                    return None;
                }
            };
            run.reproducible = second.map(|second| match second {
                Ok(Ok(again)) if again == modules => true,
                Ok(Ok(again)) => {
                    let differing: Vec<String> = modules
                        .iter()
                        .filter(|(path, bytes)| again.get(*path) != Some(*bytes))
                        .map(|(path, bytes)| {
                            let other = again.get(path).map_or_else(
                                || "missing".to_owned(),
                                |b| digest_bytes(b).as_str().to_owned(),
                            );
                            format!("{path}: {} vs {other}", digest_bytes(bytes).as_str())
                        })
                        .collect();
                    run.diagnostics.push(Diagnostic::new(
                        Severity::Info,
                        "compile.not_reproducible",
                        format!(
                            "a second build in a fresh container gave different modules ({})",
                            differing.join("; ")
                        ),
                    ));
                    false
                }
                Ok(Err(_)) | Err(_) => {
                    run.diagnostics.push(Diagnostic::new(
                        Severity::Info,
                        "compile.not_reproducible",
                        "the second build in a fresh container failed",
                    ));
                    false
                }
            });
            modules
        };

        // Assemble the artifact and verify it as the runtime will load it, guards included.
        let mut files = validated.json_files.clone();
        files.extend(modules);
        let digests: FileDigests = files
            .iter()
            .map(|(path, bytes)| (path.clone(), digest_bytes(bytes).as_str().to_owned()))
            .collect();
        let manifest = validated.template.manifest(&digests);
        let Ok(manifest) = canonical_json(&manifest) else {
            run.diagnostics.push(Diagnostic::error(
                "internal",
                "cannot serialize the manifest",
            ));
            return None;
        };
        files.insert(MANIFEST_FILE.to_owned(), manifest);
        match verify(
            &files,
            source.feature(),
            &validated.contract,
            Some(&self.engine),
        ) {
            Ok(feature) => Some((files, feature)),
            Err(diagnostic) => {
                run.diagnostics.push(diagnostic);
                None
            }
        }
    }

    /// One build: the bundle step, then the compile step, each in a fresh container. The modules
    /// by artifact path, or diagnostics.
    fn compile_in_container(
        &self,
        source_dir: &std::path::Path,
        validated: &Validated,
        cancel: Option<&AtomicBool>,
    ) -> Result<Compiled, SandboxError> {
        let guards = validated.template.guards();
        let stems: Vec<&str> = guards
            .values()
            .filter_map(|guard| guard.module.strip_prefix("hooks/")?.strip_suffix(".wasm"))
            .collect();

        // 1. Bundle (node + esbuild, through the SDK's `bundleGuard`): `/out/<stem>.js`.
        let bundles = OutputDir::new(&[])?;
        let sources: Vec<String> = guards
            .values()
            .map(|guard| format!("/src/{}", guard.source))
            .collect();
        let mut args = vec!["--input-type=module", "-e", BUNDLE_SCRIPT, "/out"];
        args.extend(sources.iter().map(String::as_str));
        let output = self.sandbox.run(&RunSpec {
            args: &args,
            mounts: Some(Mounts {
                source: source_dir,
                output: bundles.path(),
            }),
            cancel,
            ..RunSpec::default()
        })?;
        if let Some(diagnostics) = self.failure("bundle", &output)? {
            return Ok(Err(diagnostics));
        }
        let expected: BTreeSet<String> = stems.iter().map(|stem| format!("{stem}.js")).collect();
        let limits = OutputLimits {
            max_file_bytes: MAX_BUNDLE_BYTES,
            ..self.sandbox.config().output
        };
        let bundled = match collect_output(bundles.path(), &expected, limits) {
            Ok(bundled) => bundled,
            Err(diagnostics) => return Ok(Err(diagnostics)),
        };
        drop(bundles);

        // 2. Compile (extism-js with Wizer, then wasm-opt) with the clock frozen and randomness
        // fixed: `/out/<stem>.wasm`. Top-level guard code runs here.
        let inputs = tempfile::Builder::new()
            .prefix("p3b-bundles-")
            .tempdir()
            .map_err(|e| SandboxError::Io(format!("bundle directory: {e}")))?;
        let mut files = bundled;
        files.insert(INTERFACE_FILE.to_owned(), INTERFACE_DTS.as_bytes().to_vec());
        write_tree(inputs.path(), &files)
            .and_then(|()| make_readable(inputs.path()))
            .map_err(|e| SandboxError::Io(format!("bundle directory: {e}")))?;
        let modules = OutputDir::new(&[])?;
        let mut args = vec!["-c", COMPILE_SCRIPT, "compile"];
        args.extend(stems.iter().copied());
        let output = self.sandbox.run(&RunSpec {
            entrypoint: Some("/usr/bin/sh"),
            args: &args,
            env: &[("PATH", COMPILE_PATH)],
            mounts: Some(Mounts {
                source: inputs.path(),
                output: modules.path(),
            }),
            deterministic: true,
            cancel,
        })?;
        if let Some(diagnostics) = self.failure("compile", &output)? {
            return Ok(Err(diagnostics));
        }
        let expected: BTreeSet<String> = stems.iter().map(|stem| format!("{stem}.wasm")).collect();
        Ok(
            collect_output(modules.path(), &expected, self.sandbox.config().output).map(|built| {
                built
                    .into_iter()
                    .map(|(name, bytes)| (format!("hooks/{name}"), bytes))
                    .collect()
            }),
        )
    }

    /// Diagnostics for a failed container run (`None`: it succeeded). Docker failures and
    /// cancellation are errors of the build environment, not of the source.
    fn failure(
        &self,
        step: &str,
        output: &RunOutput,
    ) -> Result<Option<Vec<Diagnostic>>, SandboxError> {
        let limits = self.sandbox.config();
        let failure = match output.exit {
            Exit::Code(0) => return Ok(None),
            Exit::Docker(code) => {
                return Err(SandboxError::Docker(format!(
                    "docker run exited with {code}: {}",
                    diag::sanitize_message(&output.stderr)
                )));
            }
            Exit::Cancelled => return Err(SandboxError::Cancelled),
            Exit::TimedOut => Diagnostic::error(
                "compile.timeout",
                format!(
                    "the {step} step exceeded its {} s wall-clock limit and was killed",
                    limits.timeout.as_secs()
                ),
            ),
            Exit::Code(137) => Diagnostic::error(
                "compile.killed",
                format!(
                    "the {step} step was killed (memory limit {} MiB or another resource limit)",
                    limits.memory_bytes / (1024 * 1024)
                ),
            ),
            Exit::Code(code) => Diagnostic::error(
                "compile.failed",
                format!("the {step} step failed (exit code {code})"),
            ),
        };
        let mut diagnostics = vec![failure];
        diagnostics.extend(compiler_messages(&output.stderr));
        Ok(Some(diagnostics))
    }
}

/// Bundles each guard (`process.argv`: the output directory, then the sources) with the SDK's
/// `bundleGuard`, which confines imports to `@eachform/guest` and relative `.ts` files under the
/// source root and runs esbuild in its own limited subprocess.
const BUNDLE_SCRIPT: &str = r"
import { writeFile } from 'node:fs/promises';
import { basename } from 'node:path';
import { bundleGuard } from '/opt/eachform/guest-sdk/src/build/build-guard.ts';
const [out, ...sources] = process.argv.slice(1);
for (const source of sources) {
  try {
    const code = await bundleGuard({ source, root: '/src' });
    await writeFile(`${out}/${basename(source, '.ts')}.js`, code, { flag: 'wx' });
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}
`);
    process.exit(1);
  }
}
";

/// Compiles each bundle (`$@`: the stems) exactly as the SDK's `buildGuard` does
/// (packages/guest-sdk/src/build/build-guard.ts): extism-js with the one-export interface and
/// `--skip-opt`, then wasm-opt with the flags extism-js 1.7.0 itself passes (`WASM_OPT_FLAGS`).
const COMPILE_SCRIPT: &str = r#"set -eu
for stem in "$@"; do
  extism-js "/src/$stem.js" -i /src/interface.d.ts -o "/tmp/$stem.merged.wasm" --skip-opt
  wasm-opt --enable-reference-types --enable-bulk-memory --strip -O3 "/tmp/$stem.merged.wasm" -o "/out/$stem.wasm"
done
"#;

/// `PATH` of the compile step: extism-js runs `wasm-merge` by name.
const COMPILE_PATH: &str = "/opt/eachform/extism-js:/opt/eachform/binaryen/bin:/usr/bin";
/// The Extism JS interface file: one export, no host functions (`INTERFACE_DTS` in the SDK).
const INTERFACE_DTS: &str = "declare module \"main\" {\n  export function evaluate(): I32;\n}\n";
/// Its name next to the bundles.
const INTERFACE_FILE: &str = "interface.d.ts";
/// Largest bundle collected from the bundle step.
const MAX_BUNDLE_BYTES: u64 = 4 * 1024 * 1024;

/// Makes the compile inputs readable by the build user (`write_tree` creates `0644`/`0755`).
fn make_readable(dir: &std::path::Path) -> std::io::Result<()> {
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt as _;
        std::fs::set_permissions(dir, std::fs::Permissions::from_mode(0o755))?;
    }
    #[cfg(not(unix))]
    let _ = dir;
    Ok(())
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

/// The `validate` stage.
fn validate(input: &BuildInput<'_>, run: &mut Run) -> Option<Validated> {
    let source = input.source;
    let errors = source.check();
    if !errors.is_empty() {
        run.diagnostics.extend(errors);
        return None;
    }
    let template = match Recipe::parse(source) {
        Ok(template) => template,
        Err(errors) => {
            run.diagnostics.extend(errors);
            return None;
        }
    };
    let contract_error = |message: String| Diagnostic::error("contract.invalid", message);
    let contract: ContractBundle = match decode(input.contract) {
        Ok(contract) => contract,
        Err(e) => {
            run.diagnostics.push(contract_error(format!(
                "the contract bundle is invalid: {e}"
            )));
            return None;
        }
    };
    let contract_digest = match parse_strict(input.contract)
        .ok()
        .and_then(|value| canonical_json(&value).ok())
    {
        Some(canonical) => digest_bytes(&canonical).as_str().to_owned(),
        None => {
            run.diagnostics.push(contract_error(
                "the contract bundle cannot be canonicalized".into(),
            ));
            return None;
        }
    };
    let schemas = match contract_schemas(&contract) {
        Ok(schemas) => schemas,
        Err(e) => {
            run.diagnostics.push(contract_error(e.to_string()));
            return None;
        }
    };

    let mut json_files = BTreeMap::new();
    for path in template.json_files() {
        let bytes = source.file(&path).unwrap_or_default();
        let canonical = check_limits(bytes, path_limits(&path))
            .map_err(|e| e.to_string())
            .and_then(|()| parse_strict(bytes).map_err(|e| e.to_string()))
            .and_then(|value| canonical_json(&value).map_err(|e| e.to_string()));
        match canonical {
            Ok(canonical) => {
                json_files.insert(path, canonical);
            }
            Err(message) => run
                .diagnostics
                .push(Diagnostic::error("json.invalid", message).in_file(&path)),
        }
    }
    let fixtures = match source.file(ACCEPTANCE_FILE).map(Fixtures::parse) {
        None => None,
        Some(Ok(fixtures)) => Some(fixtures),
        Some(Err(diagnostic)) => {
            run.diagnostics.push(diagnostic);
            None
        }
    };
    if run.diagnostics.iter().any(Diagnostic::is_error) {
        return None;
    }

    // The provisional artifact (no modules yet) against the contract, with the runtime's rules.
    let mut files = json_files.clone();
    let digests: FileDigests = files
        .iter()
        .map(|(path, bytes)| (path.clone(), digest_bytes(bytes).as_str().to_owned()))
        .collect();
    let manifest = canonical_json(&template.manifest(&digests)).ok()?;
    files.insert(MANIFEST_FILE.to_owned(), manifest);
    if let Err(diagnostic) = verify(&files, source.feature(), &contract, None) {
        run.diagnostics.push(diagnostic);
        return None;
    }
    if let Recipe::Declared(declared) = &template {
        run.diagnostics.push(Diagnostic::new(
            Severity::Info,
            "manifest.declarative",
            format!(
                "declarative bundle: manifest.json is passed through unchanged (manifest {}); nothing is compiled",
                declared.digest()
            ),
        ));
    }
    if !template.guards().is_empty() && fixtures.as_ref().is_none_or(|f| f.guards.is_empty()) {
        run.diagnostics.push(Diagnostic::warning(
            "tests.missing",
            "the feature has guards but tests/acceptance.json has no guard cases",
        ));
    }
    Some(Validated {
        template,
        contract,
        contract_digest,
        schemas,
        json_files,
        fixtures,
    })
}

/// The pre-parse limits of each JSON file kind (UI trees and storage have their own).
fn path_limits(path: &str) -> eachform_protocol::Limits {
    if path == ACCEPTANCE_FILE {
        eachform_protocol::Limits {
            max_bytes: acceptance::MAX_FIXTURE_BYTES,
            max_depth: acceptance::MAX_FIXTURE_DEPTH,
        }
    } else if path.starts_with(&format!("{UI_DIR}/")) || path.starts_with(&format!("{PAGES_DIR}/"))
    {
        Document::UiTree.limits()
    } else {
        Document::FeatureStorage.limits()
    }
}

/// The `test` stage.
fn test(validated: &Validated, feature: &LoadedFeature, run: &mut Run) -> bool {
    let Some(fixtures) = &validated.fixtures else {
        return true;
    };
    run.tests = acceptance::run(fixtures, feature, &validated.contract, &validated.schemas);
    let failed = run
        .tests
        .iter()
        .filter(|test| test.outcome == TestOutcome::Failed)
        .count();
    if failed > 0 {
        run.diagnostics.push(
            Diagnostic::error(
                "tests.failed",
                format!("{failed} of {} acceptance cases failed", run.tests.len()),
            )
            .in_file(ACCEPTANCE_FILE),
        );
    }
    failed == 0
}

/// Writes `files` to a temp directory and runs the runtime's bundle verification on it.
fn verify(
    files: &BTreeMap<String, Vec<u8>>,
    feature: &str,
    contract: &ContractBundle,
    engine: Option<&SandboxEngine>,
) -> Result<LoadedFeature, Diagnostic> {
    let dir = tempfile::Builder::new()
        .prefix("p3b-artifact-")
        .tempdir()
        .map_err(|e| Diagnostic::error("internal", format!("work directory: {}", e.kind())))?;
    write_tree(dir.path(), files)
        .map_err(|e| Diagnostic::error("internal", format!("work directory: {}", e.kind())))?;
    let code = if engine.is_some() {
        "artifact.invalid"
    } else {
        "manifest.contract"
    };
    verify_feature_bundle(dir.path(), feature, contract, engine)
        .map_err(|e| Diagnostic::error(code, e.to_string()))
}

/// The source, written out for the read-only `/src` mount.
fn materialize(source: &SourceBundle) -> Result<tempfile::TempDir, SandboxError> {
    let dir = tempfile::Builder::new()
        .prefix("p3b-src-")
        .tempdir()
        .map_err(|e| SandboxError::Io(format!("source directory: {e}")))?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt as _;
        std::fs::set_permissions(dir.path(), std::fs::Permissions::from_mode(0o755))
            .map_err(|e| SandboxError::Io(format!("source directory: {e}")))?;
    }
    source
        .write_to(dir.path())
        .map_err(|e| SandboxError::Io(format!("source directory: {e}")))?;
    Ok(dir)
}

/// Diagnostics from the build CLI's stderr: one per non-empty line (at most 20), with the file
/// and line when a line starts with `<file>.ts:<line>:<column>: `.
fn compiler_messages(stderr: &str) -> Vec<Diagnostic> {
    stderr
        .lines()
        .map(str::trim)
        .filter(|line| !line.is_empty())
        .take(20)
        .map(|line| {
            let clean = diag::sanitize_message(line);
            // The bundler names feature modules by namespace: `eachform-feature:hooks/a.ts:3:7: …`.
            let clean = clean
                .strip_prefix("eachform-feature:")
                .map_or(clean.clone(), str::to_owned);
            let mut parts = clean.splitn(4, ':');
            let (file, line_no, column, rest) =
                (parts.next(), parts.next(), parts.next(), parts.next());
            match (
                file,
                line_no.and_then(|l| l.parse::<u32>().ok()),
                column,
                rest,
            ) {
                (Some(file), Some(line_no), Some(column), Some(rest))
                    if file.ends_with(".ts") && column.parse::<u32>().is_ok() =>
                {
                    Diagnostic::error("compile.rejected", rest.trim())
                        .in_file(file)
                        .at_line(line_no)
                }
                _ => Diagnostic::new(Severity::Error, "compile.output", clean),
            }
        })
        .collect()
}

/// Builds the report and, for a successful build, the descriptor. Both are checked against the
/// protocol before they leave the worker; a descriptor the protocol refuses fails the build.
fn finish(
    run: Run,
    built: Option<(BTreeMap<String, Vec<u8>>, Validated)>,
    input: &BuildInput<'_>,
    builder: &Builder,
) -> BuildResult {
    let succeeded = built.is_some()
        && run
            .stages
            .iter()
            .all(|stage| stage.outcome == StageOutcome::Succeeded);
    let retryable = run.retryable;
    let Some((files, validated)) = built.filter(|_| succeeded) else {
        let (report, report_json) = report_of(run, false);
        return BuildResult {
            report,
            report_json,
            artifact: None,
            retryable,
        };
    };
    let fallback = run.clone();
    let (report, report_json) = report_of(run, true);
    match descriptor(files, &validated, &report_json, input, builder) {
        Ok(artifact) => BuildResult {
            report,
            report_json,
            artifact: Some(artifact),
            retryable,
        },
        Err(message) => {
            let mut run = fallback;
            if let Some(stage) = run.stages.iter_mut().find(|s| s.name == StageName::Compile) {
                stage.outcome = StageOutcome::Failed;
            }
            run.diagnostics
                .push(Diagnostic::error("artifact.invalid", message));
            let (report, report_json) = report_of(run, false);
            BuildResult {
                report,
                report_json,
                artifact: None,
                retryable,
            }
        }
    }
}

/// The report of `run` and its exact bytes (canonical JSON), checked against the protocol. A
/// report the protocol would refuse (it cannot happen with sanitized diagnostics) is replaced by
/// a minimal failed one, so the control plane always gets a valid report.
fn report_of(mut run: Run, succeeded: bool) -> (BuildReport, Vec<u8>) {
    diag::cap(&mut run.diagnostics);
    let report = BuildReport {
        protocol: eachform_protocol::PROTOCOL_VERSION,
        outcome: if succeeded {
            Outcome::Succeeded
        } else {
            Outcome::Failed
        },
        stages: run.stages.clone(),
        diagnostics: run.diagnostics.iter().cloned().map(Into::into).collect(),
        tests: run.tests.clone(),
        reproducible: run.reproducible,
    };
    let report_json = canonical_json(&report).unwrap_or_default();
    match report::check_report(&report_json) {
        Ok(()) => (report, report_json),
        Err(error) => {
            let report = BuildReport {
                protocol: eachform_protocol::PROTOCOL_VERSION,
                outcome: Outcome::Failed,
                stages: run.stages,
                diagnostics: vec![
                    Diagnostic::error(
                        "internal",
                        format!("the build report is not a valid build-report: {error}"),
                    )
                    .into(),
                ],
                tests: Vec::new(),
                reproducible: None,
            };
            let report_json = canonical_json(&report).unwrap_or_default();
            (report, report_json)
        }
    }
}

fn descriptor(
    files: BTreeMap<String, Vec<u8>>,
    validated: &Validated,
    report_json: &[u8],
    input: &BuildInput<'_>,
    builder: &Builder,
) -> Result<Artifact, String> {
    let manifest = files
        .get(MANIFEST_FILE)
        .ok_or("the artifact has no manifest.json")?;
    let toolchain = builder.sandbox.toolchain();
    let descriptor = ArtifactDescriptor {
        protocol: eachform_protocol::PROTOCOL_VERSION,
        app: input
            .app
            .map_or_else(|| validated.contract.app_id.clone(), str::to_owned),
        feature: input.source.feature().to_owned(),
        version: validated.template.version().to_owned(),
        manifest: ManifestRef {
            path: MANIFEST_FILE.to_owned(),
            digest: digest_bytes(manifest).as_str().to_owned(),
            size: manifest.len() as u64,
        },
        files: files
            .iter()
            .map(|(path, bytes)| (path.clone(), report::blob_ref(bytes)))
            .collect(),
        source: DigestRef {
            digest: input.source.digest().map_err(|d| d.message)?,
        },
        contract: DigestRef {
            digest: validated.contract_digest.clone(),
        },
        build: BuildProvenance {
            build_run_id: input.build_run_id.to_owned(),
            report: report::blob_ref(report_json),
            toolchain: report::toolchain(
                &toolchain.extism_js,
                &toolchain.binaryen,
                &toolchain.guest_sdk,
                &toolchain.image,
            ),
        },
    };
    report::check_descriptor(&descriptor)
        .map_err(|error| format!("the artifact descriptor is invalid: {error}"))?;
    let descriptor_json = report::descriptor_json(&descriptor)?;
    let digest = digest_bytes(&descriptor_json).as_str().to_owned();
    Ok(Artifact {
        descriptor,
        descriptor_json,
        digest,
        files,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn compiler_lines_become_located_diagnostics() {
        let stderr = "guard /src/hooks/a.ts was rejected by the bundler:\n  hooks/a.ts:3:7: package import \"lodash\" is not allowed\n  eachform-feature:hooks/b.ts:9:1: x\n";
        let diagnostics = compiler_messages(stderr);
        assert_eq!(diagnostics.len(), 3);
        assert_eq!(diagnostics[2].file.as_deref(), Some("hooks/b.ts"));
        assert_eq!(diagnostics[2].line, Some(9));
        assert_eq!(
            diagnostics[0].message,
            "guard hooks/a.ts was rejected by the bundler:"
        );
        assert_eq!(diagnostics[1].file.as_deref(), Some("hooks/a.ts"));
        assert_eq!(diagnostics[1].line, Some(3));
        assert_eq!(diagnostics[1].code, "compile.rejected");
    }
}
