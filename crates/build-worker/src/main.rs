//! `eachform-build-worker`: compiles and validates untrusted feature source in disposable,
//! isolated containers (`docs/phase3/build-worker.md`).
//!
//! ```text
//! eachform-build-worker build --src <dir|source-bundle.json> --contract <contract.json> --out <dir>
//!                             [--app <slug>] [--image <ref>] [--timeout-secs <n>] [--no-reproducibility-check]
//!                             [--suite <fixtures.json> [--suite-revision <n>]]
//! eachform-build-worker run --control-plane <url> --credential-file <path> [--ca-file <pem>]
//!                           [--worker-id <id>] [--image <ref>] [--timeout-secs <n>] [--drain-secs <n>]
//!                           [--no-reproducibility-check] [--allow-plain-http]
//! ```
//!
//! `--suite` runs a provider suite (ADR-0026) on the built artifact like the control plane's lease
//! would (its hook is its cases' hook, its revision `--suite-revision`, default 1) and reports it
//! as the report's `evidence`. `build` writes `<out>/report.json` and, on success, `<out>/descriptor.json` and the artifact
//! files under `<out>/artifact/`; it exits 0 when the build succeeded, 1 when it failed, 2 on a
//! usage error and 3 when the build environment (Docker, the image) is broken. `run` leases builds
//! from the control plane until SIGINT/SIGTERM. It labels its containers with its worker id and
//! first removes any container a previous run with the same `--worker-id` left behind; give each
//! worker a stable id (for example its pod or host name). After the first SIGTERM it finishes
//! the current build for at most `--drain-secs` (default 20), then cancels it.
//!
//! The hidden `__compile-probe` subcommand serves the runtime sandbox's compile-budget probe
//! (`eachform_runtime::sandbox::compile_probe_main`): the worker verifies built modules with the
//! runtime's `SandboxEngine::load`, which compiles untrusted modules in a limited child process of
//! this binary first.

use std::ffi::OsString;
use std::io::Read as _;
use std::path::{Path, PathBuf};
use std::process::ExitCode;
use std::time::Duration;

use eachform_build_worker::acceptance;
use eachform_build_worker::control::{self, LoopConfig};
use eachform_build_worker::evidence::Suite;
use eachform_build_worker::ids;
use eachform_build_worker::pipeline::{BuildInput, Builder, BuilderConfig};
use eachform_build_worker::report::Outcome;
use eachform_build_worker::sandbox::SandboxConfig;
use eachform_build_worker::source::{MAX_BUNDLE_JSON_BYTES, SourceBundle};
use eachform_protocol::Document;
use eachform_runtime::sandbox::{PROBE_SUBCOMMAND, compile_probe_main};

const USAGE: &str = "usage:
  eachform-build-worker build --src <dir|source-bundle.json> --contract <file> --out <dir>
                              [--app <slug>] [--image <ref>] [--timeout-secs <n>] [--no-reproducibility-check]
                              [--suite <fixtures.json> [--suite-revision <n>]]
  eachform-build-worker run --control-plane <url> --credential-file <path> [--ca-file <pem>]
                            [--worker-id <id>] [--image <ref>] [--timeout-secs <n>] [--drain-secs <n>]
                            [--no-reproducibility-check] [--allow-plain-http]";

fn main() -> ExitCode {
    let mut args = std::env::args_os().skip(1);
    let command = args.next();
    match command.as_ref().and_then(|c| c.to_str()) {
        Some(PROBE_SUBCOMMAND) => compile_probe_main(args),
        Some("build") => exit(build(args.collect())),
        Some("run") => exit(run(args.collect())),
        Some("--version") => {
            say(&format!(
                "eachform-build-worker {} (protocol {})",
                env!("CARGO_PKG_VERSION"),
                eachform_build_worker::supported_protocol_version()
            ));
            ExitCode::SUCCESS
        }
        _ => {
            complain(USAGE);
            ExitCode::from(2)
        }
    }
}

/// Error exit codes.
enum Failure {
    /// 1: the build failed.
    Build,
    /// 2: bad arguments.
    Usage(String),
    /// 3: the build environment or the worker failed.
    Environment(String),
}

fn exit(result: Result<(), Failure>) -> ExitCode {
    match result {
        Ok(()) => ExitCode::SUCCESS,
        Err(Failure::Build) => ExitCode::from(1),
        Err(Failure::Usage(message)) => {
            complain(&format!("{message}\n{USAGE}"));
            ExitCode::from(2)
        }
        Err(Failure::Environment(message)) => {
            complain(&message);
            ExitCode::from(3)
        }
    }
}

#[allow(clippy::print_stdout, reason = "CLI output")]
fn say(text: &str) {
    println!("{text}");
}

#[allow(clippy::print_stderr, reason = "CLI diagnostics")]
fn complain(text: &str) {
    eprintln!("{text}");
}

/// Parsed `--flag value` options.
#[derive(Debug, Default)]
struct Options {
    values: std::collections::BTreeMap<String, String>,
    switches: std::collections::BTreeSet<String>,
}

impl Options {
    fn parse(args: Vec<OsString>, valued: &[&str], switches: &[&str]) -> Result<Self, Failure> {
        let mut options = Self::default();
        let mut args = args.into_iter();
        while let Some(arg) = args.next() {
            let arg = arg
                .into_string()
                .map_err(|_| Failure::Usage("arguments must be UTF-8".into()))?;
            let name = arg.trim_start_matches("--").to_owned();
            if !arg.starts_with("--") {
                return Err(Failure::Usage(format!("unexpected argument `{arg}`")));
            }
            if switches.contains(&name.as_str()) {
                options.switches.insert(name);
            } else if valued.contains(&name.as_str()) {
                let value = args
                    .next()
                    .and_then(|v| v.into_string().ok())
                    .ok_or_else(|| Failure::Usage(format!("--{name} needs a value")))?;
                if options.values.insert(name.clone(), value).is_some() {
                    return Err(Failure::Usage(format!("--{name} given twice")));
                }
            } else {
                return Err(Failure::Usage(format!("unknown option `{arg}`")));
            }
        }
        Ok(options)
    }

    fn required(&self, name: &str) -> Result<&str, Failure> {
        self.values
            .get(name)
            .map(String::as_str)
            .ok_or_else(|| Failure::Usage(format!("--{name} is required")))
    }

    fn sandbox(&self, label: String) -> Result<SandboxConfig, Failure> {
        let mut config = SandboxConfig {
            label,
            ..SandboxConfig::default()
        };
        if let Some(image) = self.values.get("image") {
            config.image.clone_from(image);
        }
        if let Some(secs) = self.values.get("timeout-secs") {
            let secs: u64 = secs
                .parse()
                .ok()
                .filter(|s| (1..=3600).contains(s))
                .ok_or_else(|| Failure::Usage("--timeout-secs must be 1..=3600".into()))?;
            config.timeout = Duration::from_secs(secs);
        }
        Ok(config)
    }

    fn builder(&self, label: String) -> Result<Builder, Failure> {
        let probe = std::env::current_exe()
            .map_err(|e| Failure::Environment(format!("current executable: {e}")))?;
        Builder::new(BuilderConfig {
            sandbox: self.sandbox(label)?,
            probe_program: Some(probe),
            check_reproducibility: !self.switches.contains("no-reproducibility-check"),
        })
        .map_err(Failure::Environment)
    }
}

/// The `--suite` of a local build: its hook is its first case's, its revision `--suite-revision`.
fn local_suite(options: &Options) -> Result<Vec<Suite>, Failure> {
    let Some(path) = options.values.get("suite") else {
        return Ok(Vec::new());
    };
    let revision = match options.values.get("suite-revision") {
        None => 1,
        Some(text) => text
            .parse::<u32>()
            .ok()
            .filter(|n| *n >= 1)
            .ok_or_else(|| Failure::Usage("--suite-revision must be a positive integer".into()))?,
    };
    let bytes = read_capped(Path::new(path), acceptance::MAX_FIXTURE_BYTES)?;
    let hook = serde_json::from_slice::<serde_json::Value>(&bytes)
        .ok()
        .and_then(|v| {
            v.pointer("/guards/0/hook")
                .and_then(|h| h.as_str())
                .map(str::to_owned)
        })
        .ok_or_else(|| Failure::Usage(format!("{path}: a suite needs at least one guard case")))?;
    let suite = Suite::from_bytes(&hook, revision, &bytes)
        .map_err(|why| Failure::Usage(format!("{path}: {why}")))?;
    Ok(vec![suite])
}

fn build(args: Vec<OsString>) -> Result<(), Failure> {
    let options = Options::parse(
        args,
        &[
            "src",
            "contract",
            "out",
            "app",
            "image",
            "timeout-secs",
            "suite",
            "suite-revision",
        ],
        &["no-reproducibility-check"],
    )?;
    let src = PathBuf::from(options.required("src")?);
    let contract_path = PathBuf::from(options.required("contract")?);
    let out = PathBuf::from(options.required("out")?);
    if out.exists() && std::fs::read_dir(&out).map_or(true, |mut d| d.next().is_some()) {
        return Err(Failure::Usage(format!(
            "--out {} must not exist or be an empty directory",
            out.display()
        )));
    }
    let source = if src.is_dir() {
        SourceBundle::from_dir(&src).map_err(|errors| {
            let messages: Vec<String> = errors
                .iter()
                .map(|d| format!("{}: {}", d.file.as_deref().unwrap_or("-"), d.message))
                .collect();
            Failure::Usage(format!(
                "cannot pack {}: {}",
                src.display(),
                messages.join("; ")
            ))
        })?
    } else {
        let bytes = read_capped(&src, MAX_BUNDLE_JSON_BYTES)?;
        SourceBundle::from_json(&bytes)
            .map_err(|d| Failure::Usage(format!("{}: {}", src.display(), d.message)))?
    };
    let contract = read_capped(&contract_path, Document::ContractBundle.limits().max_bytes)?;
    let suites = local_suite(&options)?;
    // A one-off build: its own container label, nothing of an earlier run to sweep.
    let label = format!(
        "build-{}",
        ids::uuid_v7().map_err(|e| Failure::Environment(format!("build id: {e}")))?
    );
    let builder = options.builder(label)?;
    let build_run_id =
        ids::uuid_v7().map_err(|e| Failure::Environment(format!("build id: {e}")))?;
    let result = builder.build(&BuildInput {
        source: &source,
        contract: &contract,
        app: options.values.get("app").map(String::as_str),
        build_run_id: &build_run_id,
        cancel: None,
        suites: &suites,
    });

    let write = |path: &Path, bytes: &[u8]| {
        if let Some(parent) = path.parent() {
            std::fs::create_dir_all(parent)?;
        }
        std::fs::write(path, bytes)
    };
    let io = |e: std::io::Error| Failure::Environment(format!("writing {}: {e}", out.display()));
    write(&out.join("report.json"), &result.report_json).map_err(io)?;
    if let Some(artifact) = &result.artifact {
        write(&out.join("descriptor.json"), &artifact.descriptor_json).map_err(io)?;
        for (path, bytes) in &artifact.files {
            write(&out.join("artifact").join(path), bytes).map_err(io)?;
        }
    }

    let report = &result.report;
    say(&format!(
        "build {build_run_id}: {}",
        match report.outcome {
            Outcome::Succeeded => "succeeded",
            Outcome::Failed => "failed",
        }
    ));
    for stage in &report.stages {
        say(&format!(
            "  {:<9} {:?} ({} ms)",
            format!("{:?}", stage.name).to_lowercase(),
            stage.outcome,
            stage.duration_ms
        ));
    }
    for test in &report.tests {
        say(&format!("  test {:?}: {}", test.outcome, test.name));
    }
    for suite in &report.evidence {
        let passed = suite
            .tests
            .iter()
            .filter(|t| t.outcome == eachform_protocol::TestOutcome::Passed)
            .count();
        say(&format!(
            "  evidence {} revision {} {}: {passed} of {} passed",
            suite.hook,
            suite.revision,
            suite.digest,
            suite.tests.len()
        ));
    }
    for diagnostic in &report.diagnostics {
        let at = match (&diagnostic.file, diagnostic.line) {
            (Some(file), Some(line)) => format!("{file}:{line}: "),
            (Some(file), None) => format!("{file}: "),
            _ => String::new(),
        };
        say(&format!(
            "  {:?} {}: {at}{}",
            diagnostic.severity, diagnostic.code, diagnostic.message
        ));
    }
    match report.reproducible {
        Some(true) => say("  reproducible: yes"),
        Some(false) => say("  reproducible: no"),
        None => say("  reproducible: not checked"),
    }
    if let Some(artifact) = &result.artifact {
        say(&format!("artifact {}", artifact.digest));
    }
    say(&format!("report {}", out.join("report.json").display()));
    if result.retryable {
        return Err(Failure::Environment(
            "the build environment failed; see the report".into(),
        ));
    }
    match report.outcome {
        Outcome::Succeeded => Ok(()),
        Outcome::Failed => Err(Failure::Build),
    }
}

fn run(args: Vec<OsString>) -> Result<(), Failure> {
    let options = Options::parse(
        args,
        &[
            "control-plane",
            "credential-file",
            "ca-file",
            "worker-id",
            "image",
            "timeout-secs",
            "drain-secs",
        ],
        &["no-reproducibility-check", "allow-plain-http"],
    )?;
    let control_plane = options.required("control-plane")?.to_owned();
    let credential_file = PathBuf::from(options.required("credential-file")?);
    let worker_id = match options.values.get("worker-id") {
        Some(id) => id.clone(),
        None => format!(
            "worker-{}",
            ids::uuid_v7().map_err(|e| Failure::Environment(format!("build id: {e}")))?
        ),
    };
    // The worker's containers carry its id, so a restarted worker (same --worker-id) removes
    // what a previous run left behind before it leases anything (P3X-2).
    let builder = options.builder(container_label(&worker_id))?;
    let mut config = LoopConfig::new(
        &control_plane,
        &credential_file,
        worker_id,
        options.switches.contains("allow-plain-http"),
    )
    .map_err(Failure::Usage)?;
    config.ca_file = options.values.get("ca-file").map(PathBuf::from);
    if let Some(secs) = options.values.get("drain-secs") {
        let secs: u64 = secs
            .parse()
            .ok()
            .filter(|s| (1..=3600).contains(s))
            .ok_or_else(|| Failure::Usage("--drain-secs must be 1..=3600".into()))?;
        config.drain_timeout = Duration::from_secs(secs);
    }
    control::init_logging();
    match builder.sandbox().sweep() {
        Ok(0) => {}
        Ok(removed) => control::log_swept(removed),
        Err(error) => {
            return Err(Failure::Environment(format!(
                "cannot remove leftover build containers: {error}"
            )));
        }
    }
    control::run_until_signalled(builder, config).map_err(Failure::Environment)
}

/// The container label value for `worker_id`: `[A-Za-z0-9_.-]`, at most 64 characters (others
/// become `-`; a longer id keeps its first 47 characters and a digest of the whole).
fn container_label(worker_id: &str) -> String {
    let clean: String = worker_id
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || "_.-".contains(c) {
                c
            } else {
                '-'
            }
        })
        .collect();
    if clean.len() <= 64 && clean == worker_id {
        return clean;
    }
    let digest = eachform_protocol::digest_bytes(worker_id.as_bytes());
    let hex = digest.as_str().trim_start_matches("sha256:");
    format!("{}-{}", &clean[..clean.len().min(47)], &hex[..16])
}

fn read_capped(path: &Path, max: usize) -> Result<Vec<u8>, Failure> {
    let file = std::fs::File::open(path)
        .map_err(|e| Failure::Usage(format!("{}: {e}", path.display())))?;
    let mut bytes = Vec::new();
    file.take(max as u64 + 1)
        .read_to_end(&mut bytes)
        .map_err(|e| Failure::Usage(format!("{}: {e}", path.display())))?;
    if bytes.len() > max {
        return Err(Failure::Usage(format!(
            "{} is larger than {max} bytes",
            path.display()
        )));
    }
    Ok(bytes)
}
