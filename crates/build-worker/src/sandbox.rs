//! The isolation wrapper: one fresh, locked-down Docker container per build step.
//!
//! [`BuildSandbox::run`] creates the container with `docker create` and these flags (each one is
//! justified in `docs/phase3/build-worker.md`), then runs it with `docker start --attach`:
//!
//! - a unique `--name` (`adaptive-build-<random>`) and a `dev.adaptive.build-worker` label whose
//!   value identifies the worker ([`BuildSandbox::sweep`] removes its leftovers at start-up);
//!   `--pull never` (only the pinned local image, by id);
//! - `--network none`, `--read-only`, `--cap-drop ALL`, `--security-opt no-new-privileges`,
//!   Docker's default seccomp profile (never disabled), `--ipc none`;
//! - `--pids-limit`, `--memory` equal to `--memory-swap` (no swap), `--cpus`;
//! - `--ulimit core=0`, `nofile`, `fsize` (largest file any process may write), and `cpu`
//!   (`RLIMIT_CPU`: CPU seconds per process, what the CPU limit allows over the in-container
//!   wall clock);
//! - the image's `bounded` wrapper as entrypoint: the step runs under `timeout --signal=KILL` as
//!   the container's PID 1, so the container ends by itself [`IN_CONTAINER_GRACE`] after the
//!   worker's own limit even if the worker died (a SIGKILL, an OOM kill, a crash);
//! - a non-root `--user` (the worker's own uid/gid, or 65532 when the worker runs as root) with
//!   a generated read-only `/etc/passwd` that gives it a home directory;
//! - size-limited `noexec,nosuid,nodev` tmpfs mounts for `/tmp` and that home directory;
//! - the source mounted read-only at `/src`, and an empty output directory at `/out`, the only
//!   writable bind mount;
//! - `--log-driver none` (output only reaches the worker through the attached pipes, which it
//!   caps; nothing accumulates in the daemon), no environment from the worker.
//!
//! A wall-clock timeout kills the container (`docker kill`) and the worker then removes it
//! (`docker rm -f`) and checks that it is gone, on every path. A failure before the container
//! ran is Docker's ([`Exit::Docker`]); once it ran, its exit code (`docker inspect`) is the
//! build's, whatever it is. Output is collected afterwards by
//! [`collect_output`]: regular files only (no symlinks, hard links or special files), only the
//! expected names, within file-count and size caps.

use std::collections::{BTreeMap, BTreeSet};
use std::io::Read as _;
use std::path::{Path, PathBuf};
use std::process::{Child, Command, ExitStatus, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::thread;
use std::time::{Duration, Instant};

use adaptive_runtime::sandbox::MAX_MODULE_BYTES;
use serde::Deserialize;

use crate::diag::{Diagnostic, sanitize_message};

/// Label key on every build container (its value is [`SandboxConfig::label`]).
pub const CONTAINER_LABEL: &str = "dev.adaptive.build-worker";
/// Prefix of every build container name.
pub const CONTAINER_PREFIX: &str = "adaptive-build-";
/// The default image reference (`mise run build-worker:image`).
pub const DEFAULT_IMAGE: &str = "adaptive-build-worker:dev";
/// The build user when the worker itself runs as root (distroless `nonroot`).
const FALLBACK_UID: u32 = 65532;
/// The build user's home directory inside the container (extism-js keeps a Wasmtime cache there).
const BUILD_HOME: &str = "/home/build";
/// Most bytes kept from each of the container's stdout and stderr.
const MAX_STREAM_BYTES: usize = 64 * 1024;
/// How long `docker kill`/`docker rm` may take before the worker gives up on them.
const DOCKER_CONTROL_TIMEOUT: Duration = Duration::from_secs(30);
/// The image's step wrapper (`infra/build-worker/bounded.sh`): runs the step under
/// `timeout --signal=KILL` as the container's PID 1.
const BOUNDED: &str = "/opt/adaptive/bin/bounded";
/// The default step program (the image's Node.js).
const NODE: &str = "/opt/adaptive/node/bin/node";
/// Environment variable `bounded` turns into `LD_PRELOAD` for the step alone.
const STEP_PRELOAD: &str = "ADAPTIVE_STEP_PRELOAD";
/// How much longer than the worker's own wall-clock limit a step may run inside its container
/// before the container kills it itself (the worker normally kills it first).
pub const IN_CONTAINER_GRACE: Duration = Duration::from_secs(15);

/// Resource limits and settings of the build container.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SandboxConfig {
    /// The Docker CLI (looked up on the worker's `PATH` when relative).
    pub docker: PathBuf,
    /// Image reference; resolved to its id once, and every container runs that id.
    pub image: String,
    /// Wall-clock limit of one container run.
    pub timeout: Duration,
    /// Memory limit (`--memory` and `--memory-swap`), bytes.
    pub memory_bytes: u64,
    /// CPU limit (`--cpus`), in millicpus.
    pub millicpus: u32,
    /// Process and thread limit (`--pids-limit`).
    pub pids: u32,
    /// Size of the `/tmp` tmpfs, bytes.
    pub tmp_bytes: u64,
    /// Size of the home-directory tmpfs, bytes.
    pub home_bytes: u64,
    /// Largest file any process may write (`--ulimit fsize`), bytes.
    pub max_file_bytes: u64,
    /// Open files per process (`--ulimit nofile`).
    pub nofile: u32,
    /// Caps on what may be collected from `/out`.
    pub output: OutputLimits,
    /// Value of the [`CONTAINER_LABEL`] label (`[A-Za-z0-9_.-]`, 1-64 characters), so a worker
    /// or a test can find its own containers.
    pub label: String,
}

impl Default for SandboxConfig {
    fn default() -> Self {
        Self {
            docker: PathBuf::from("docker"),
            image: DEFAULT_IMAGE.to_owned(),
            timeout: Duration::from_secs(180),
            memory_bytes: 1536 * MIB,
            millicpus: 2000,
            pids: 256,
            tmp_bytes: 256 * MIB,
            home_bytes: 64 * MIB,
            max_file_bytes: 64 * MIB,
            nofile: 1024,
            output: OutputLimits::default(),
            label: "1".to_owned(),
        }
    }
}

const MIB: u64 = 1024 * 1024;

/// Caps on the collected output directory.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct OutputLimits {
    /// Most entries (files and directories) scanned.
    pub max_entries: usize,
    /// Largest single file, bytes.
    pub max_file_bytes: u64,
    /// Largest total, bytes.
    pub max_total_bytes: u64,
    /// Deepest directory nesting below `/out`.
    pub max_depth: usize,
}

impl Default for OutputLimits {
    fn default() -> Self {
        Self {
            max_entries: 64,
            // The runtime's module cap: a larger file could never load, and the control plane
            // refuses blobs over it (management `MAX_BLOB_BYTES`, the same 32 MiB).
            max_file_bytes: MAX_MODULE_BYTES as u64,
            max_total_bytes: 2 * MAX_MODULE_BYTES as u64,
            max_depth: 2,
        }
    }
}

/// Why a sandbox operation failed (not the build's fault: the worker or Docker is broken).
#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
pub enum SandboxError {
    /// The Docker CLI could not be started or answered unexpectedly.
    #[error("docker: {0}")]
    Docker(String),
    /// The image is missing or not what was expected.
    #[error("build image: {0}")]
    Image(String),
    /// A container could not be removed.
    #[error("container {0} could not be removed")]
    Leftover(String),
    /// Local I/O (work directories).
    #[error("{0}")]
    Io(String),
    /// The caller cancelled the build.
    #[error("the build was cancelled")]
    Cancelled,
}

/// Versions recorded in the image (`/opt/adaptive/toolchain.json`) plus its id.
#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Toolchain {
    /// toolchain.json format (1).
    pub protocol: u32,
    /// Node.js version.
    pub node: String,
    /// extism-js version.
    #[serde(rename = "extism-js")]
    pub extism_js: String,
    /// Binaryen version.
    pub binaryen: String,
    /// esbuild version.
    pub esbuild: String,
    /// libfaketime version (freezes the compile step's clock).
    pub libfaketime: String,
    /// Digest of the baked guest SDK.
    #[serde(rename = "guest-sdk")]
    pub guest_sdk: String,
    /// Image id (`sha256:…`), filled in by the worker.
    #[serde(skip)]
    pub image: String,
}

/// How a container run ended.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Exit {
    /// The container's main process exited with this code (137: killed, e.g. out of memory).
    Code(i32),
    /// Docker itself failed and the container never ran (the client's exit code): an
    /// infrastructure error.
    Docker(i32),
    /// The wall-clock limit expired and the container was killed.
    TimedOut,
    /// The caller cancelled the run and the container was killed.
    Cancelled,
}

/// The result of one container run.
#[derive(Debug, Clone)]
pub struct RunOutput {
    /// How it ended.
    pub exit: Exit,
    /// Up to 64 KiB of stdout (lossy UTF-8).
    pub stdout: String,
    /// Up to 64 KiB of stderr (lossy UTF-8).
    pub stderr: String,
    /// Wall-clock time.
    pub duration: Duration,
}

impl RunOutput {
    /// Whether the main process exited with 0.
    #[must_use]
    pub fn succeeded(&self) -> bool {
        self.exit == Exit::Code(0)
    }
}

/// Mounts of one run.
#[derive(Debug, Clone, Copy)]
pub struct Mounts<'a> {
    /// Host directory mounted read-only at `/src`.
    pub source: &'a Path,
    /// Host directory mounted read-write at `/out`.
    pub output: &'a Path,
}

/// One container run.
#[derive(Debug, Clone, Copy, Default)]
pub struct RunSpec<'a> {
    /// Replaces the image's entrypoint (`node`), e.g. `/usr/bin/sh`.
    pub entrypoint: Option<&'a str>,
    /// Arguments to the entrypoint.
    pub args: &'a [&'a str],
    /// Extra environment variables (names and values are the worker's own constants).
    pub env: &'a [(&'a str, &'a str)],
    /// `/src` and `/out`; none for runs that need no files.
    pub mounts: Option<Mounts<'a>>,
    /// The compile step: freeze the clock (libfaketime preloaded) and make randomness
    /// deterministic (`getrandom` fails with `ENOSYS` under [`COMPILE_SECCOMP`], and
    /// `/dev/urandom` is `/dev/zero`), so Wizer snapshots are bit-for-bit reproducible.
    pub deterministic: bool,
    /// Set to kill the container early.
    pub cancel: Option<&'a AtomicBool>,
}

/// The compile step's seccomp profile: Docker's default (moby/profiles `seccomp/default.json` at
/// 9ee3204f0d0cfa19ca2c6a7b0fcf5a2b353954ae, Apache-2.0) with one change, `getrandom` fails with
/// `ENOSYS` (38) instead of being allowed, so callers fall back to `/dev/urandom`.
pub const COMPILE_SECCOMP: &str = include_str!("../../../infra/build-worker/seccomp-compile.json");
/// libfaketime in the image.
const FAKETIME_LIBRARY: &str = "/opt/adaptive/faketime/libfaketime.so.1";
/// The frozen build-time clock (an absolute `FAKETIME` value stops the clock there).
const FAKETIME: &str = "2000-01-01 00:00:00";

/// A resolved build image plus the settings to run it.
#[derive(Debug, Clone)]
pub struct BuildSandbox {
    config: SandboxConfig,
    image_id: String,
    toolchain: Toolchain,
    user: (u32, u32),
}

impl BuildSandbox {
    /// Resolves the image to its id and reads its toolchain manifest (in a sandboxed run).
    ///
    /// # Errors
    ///
    /// Docker is unavailable, the image is missing, or its toolchain manifest is invalid.
    pub fn new(config: SandboxConfig) -> Result<Self, SandboxError> {
        let label_ok = (1..=64).contains(&config.label.len())
            && config
                .label
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b"_.-".contains(&b));
        if !label_ok {
            return Err(SandboxError::Io(
                "the container label must be [A-Za-z0-9_.-]{1,64}".into(),
            ));
        }
        let inspect = docker_output(
            &config.docker,
            &["image", "inspect", "--format", "{{.Id}}", &config.image],
        )?;
        let image_id = inspect.trim().to_owned();
        if !is_digest(&image_id) {
            return Err(SandboxError::Image(format!(
                "`{}` has no sha256 image id (run `mise run build-worker:image`)",
                config.image
            )));
        }
        let mut sandbox = Self {
            config,
            image_id,
            toolchain: Toolchain {
                protocol: 1,
                node: String::new(),
                extism_js: String::new(),
                binaryen: String::new(),
                esbuild: String::new(),
                libfaketime: String::new(),
                guest_sdk: String::new(),
                image: String::new(),
            },
            user: build_user(),
        };
        let printed = sandbox.run(&RunSpec {
            args: &[
                "-p",
                "require('node:fs').readFileSync('/opt/adaptive/toolchain.json', 'utf8')",
            ],
            ..RunSpec::default()
        })?;
        if !printed.succeeded() {
            return Err(SandboxError::Image(format!(
                "cannot read the toolchain manifest: {}",
                sanitize_message(&printed.stderr)
            )));
        }
        let mut toolchain: Toolchain = serde_json::from_str(printed.stdout.trim())
            .map_err(|e| SandboxError::Image(format!("invalid toolchain manifest: {e}")))?;
        if toolchain.protocol != 1 || !is_digest(&toolchain.guest_sdk) {
            return Err(SandboxError::Image("unsupported toolchain manifest".into()));
        }
        toolchain.image.clone_from(&sandbox.image_id);
        sandbox.toolchain = toolchain;
        Ok(sandbox)
    }

    /// The settings.
    #[must_use]
    pub fn config(&self) -> &SandboxConfig {
        &self.config
    }

    /// The image's toolchain manifest and id.
    #[must_use]
    pub fn toolchain(&self) -> &Toolchain {
        &self.toolchain
    }

    /// Runs `spec` in a fresh container (module docs). Blocks until the container exited, timed
    /// out or was cancelled, and has been removed.
    ///
    /// # Errors
    ///
    /// Docker could not be started, a work file could not be written, or the container could
    /// not be removed. A failing, timed-out or cancelled build is an `Ok` with that [`Exit`].
    pub fn run(&self, spec: &RunSpec<'_>) -> Result<RunOutput, SandboxError> {
        let scratch = tempfile::Builder::new()
            .prefix("p3b-sandbox-")
            .tempdir()
            .map_err(|e| SandboxError::Io(format!("work directory: {e}")))?;
        let passwd = scratch.path().join("passwd");
        let (uid, gid) = self.user;
        std::fs::write(
            &passwd,
            format!("root:x:0:0:root:/root:/sbin/nologin\nbuild:x:{uid}:{gid}:build:{BUILD_HOME}:/sbin/nologin\n"),
        )
        .map_err(|e| SandboxError::Io(format!("passwd: {e}")))?;
        set_mode(&passwd, 0o644)?;
        set_mode(scratch.path(), 0o755)?;
        let seccomp = scratch.path().join("seccomp.json");
        if spec.deterministic {
            std::fs::write(&seccomp, COMPILE_SECCOMP)
                .map_err(|e| SandboxError::Io(format!("seccomp profile: {e}")))?;
        }

        let name = format!("{CONTAINER_PREFIX}{}", random_hex(8)?);
        let started = Instant::now();
        let mut guard = ContainerGuard {
            docker: &self.config.docker,
            name: &name,
            removed: false,
        };
        // `docker create`, then `docker start --attach` (P3X-10): a failure before the
        // container runs is Docker's, and once it ran its own exit code is the build's, even
        // 125-127, which `docker run` also uses for its own failures.
        let mut create: Vec<String> = self.run_args(&name, &passwd, &seccomp, spec)?;
        create.extend(spec.args.iter().map(|arg| (*arg).to_owned()));
        let create: Vec<&str> = create.iter().map(String::as_str).collect();
        docker_output(&self.config.docker, &create)?;
        let mut child = Command::new(&self.config.docker)
            .args(["start", "--attach", name.as_str()])
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .map_err(|e| SandboxError::Docker(format!("cannot start docker: {e}")))?;
        let stdout = child
            .stdout
            .take()
            .map(|pipe| capture(pipe, MAX_STREAM_BYTES));
        let stderr = child
            .stderr
            .take()
            .map(|pipe| capture(pipe, MAX_STREAM_BYTES));
        let deadline = started + self.config.timeout;
        let exit = match wait_until(&mut child, deadline, spec.cancel) {
            Waited::Exited(status) => {
                if status.code().is_none() {
                    // The attached client died: the container may still run.
                    guard.kill();
                }
                self.exit_of(&name, status)
            }
            stopped @ (Waited::Deadline | Waited::Cancelled) => {
                // Kill the container itself: killing the attached client would leave it running.
                guard.kill();
                let _ignored = child.kill();
                let _ignored = child.wait();
                if stopped == Waited::Cancelled {
                    Exit::Cancelled
                } else {
                    Exit::TimedOut
                }
            }
        };
        let duration = started.elapsed();
        guard.remove()?;
        let stdout = stdout.map(join_capture).unwrap_or_default();
        let stderr = stderr.map(join_capture).unwrap_or_default();
        Ok(RunOutput {
            exit,
            stdout,
            stderr,
            duration,
        })
    }

    /// How a container that `docker start --attach` waited for ended: its own exit code if it
    /// ran (`State.StartedAt` set), else a Docker failure with the client's code.
    fn exit_of(&self, name: &str, client: ExitStatus) -> Exit {
        let client_code = client.code().unwrap_or(-1);
        let Ok(state) = docker_output(
            &self.config.docker,
            &[
                "inspect",
                "--format",
                "{{.State.StartedAt}} {{.State.ExitCode}}",
                name,
            ],
        ) else {
            return Exit::Docker(client_code);
        };
        classify_state(&state).unwrap_or(Exit::Docker(client_code))
    }

    /// Removes every container this worker's label marks (running or exited): leftovers of a
    /// previous run of the same worker that died without cleaning up (P3X-2). Call it at
    /// start-up, before any build runs; returns how many were removed.
    ///
    /// # Errors
    ///
    /// The Docker CLI failed.
    pub fn sweep(&self) -> Result<usize, SandboxError> {
        let filter = format!("label={CONTAINER_LABEL}={}", self.config.label);
        let listed = docker_output(&self.config.docker, &["ps", "-aq", "--filter", &filter])?;
        let ids: Vec<&str> = listed.split_whitespace().collect();
        if ids.is_empty() {
            return Ok(0);
        }
        let mut remove = vec!["rm", "-f"];
        remove.extend(ids.iter().copied());
        docker_status(&self.config.docker, &remove)?;
        Ok(ids.len())
    }

    /// The in-container wall-clock limit (`timeout --signal=KILL` as PID 1): the worker's own
    /// limit plus [`IN_CONTAINER_GRACE`], so the worker's deadline normally fires first.
    fn container_seconds(&self) -> u64 {
        self.config
            .timeout
            .as_secs()
            .saturating_add(u64::from(self.config.timeout.subsec_nanos() > 0))
            .saturating_add(IN_CONTAINER_GRACE.as_secs())
    }

    /// `RLIMIT_CPU` (seconds of CPU time per process): what the CPU limit allows over the
    /// in-container wall-clock limit.
    fn cpu_seconds(&self) -> u64 {
        let millis = u64::from(self.config.millicpus.max(1));
        (self.container_seconds().saturating_mul(millis)).div_ceil(1000)
    }

    fn run_args(
        &self,
        name: &str,
        passwd: &Path,
        seccomp: &Path,
        spec: &RunSpec<'_>,
    ) -> Result<Vec<String>, SandboxError> {
        let c = &self.config;
        let (uid, gid) = self.user;
        let label = format!("{CONTAINER_LABEL}={}", c.label);
        let mut args: Vec<String> = [
            "create",
            "--name",
            name,
            "--label",
            &label,
            "--pull",
            "never",
            "--network",
            "none",
            "--read-only",
            "--cap-drop",
            "ALL",
            "--security-opt",
            "no-new-privileges",
            "--ipc",
            "none",
            "--log-driver",
            "none",
            "--no-healthcheck",
            "--hostname",
            "build",
            "--workdir",
            "/tmp",
        ]
        .iter()
        .map(|s| (*s).to_owned())
        .collect();
        args.extend([
            "--pids-limit".into(),
            c.pids.to_string(),
            "--memory".into(),
            format!("{}b", c.memory_bytes),
            "--memory-swap".into(),
            format!("{}b", c.memory_bytes),
            "--cpus".into(),
            format!("{}.{:03}", c.millicpus / 1000, c.millicpus % 1000),
            "--ulimit".into(),
            "core=0:0".into(),
            "--ulimit".into(),
            format!("cpu={0}:{0}", self.cpu_seconds()),
            "--ulimit".into(),
            format!("nofile={0}:{0}", c.nofile),
            "--ulimit".into(),
            format!("fsize={0}:{0}", c.max_file_bytes),
            "--user".into(),
            format!("{uid}:{gid}"),
            "--tmpfs".into(),
            format!("/tmp:rw,noexec,nosuid,nodev,size={},mode=1777", c.tmp_bytes),
            "--tmpfs".into(),
            format!(
                "{BUILD_HOME}:rw,noexec,nosuid,nodev,size={},uid={uid},gid={gid},mode=0700",
                c.home_bytes
            ),
            "--mount".into(),
            bind_mount(passwd, "/etc/passwd", true)?,
        ]);
        if let Some(mounts) = spec.mounts {
            args.push("--mount".into());
            args.push(bind_mount(mounts.source, "/src", true)?);
            args.push("--mount".into());
            args.push(bind_mount(mounts.output, "/out", false)?);
        }
        let mut env: Vec<(&str, &str)> = spec.env.to_vec();
        if spec.deterministic {
            let profile = seccomp
                .to_str()
                .ok_or_else(|| SandboxError::Io("work directory path is not UTF-8".into()))?;
            args.extend([
                "--security-opt".into(),
                format!("seccomp={profile}"),
                "--device".into(),
                "/dev/zero:/dev/urandom:r".into(),
            ]);
            // `bounded` sets LD_PRELOAD for the step only: its own `timeout` must keep the
            // real clock.
            env.extend([(STEP_PRELOAD, FAKETIME_LIBRARY), ("FAKETIME", FAKETIME)]);
        }
        for (key, value) in env {
            if key.is_empty() || key.contains('=') || value.contains(['\0', '\n']) {
                return Err(SandboxError::Io(format!(
                    "invalid environment variable `{key}`"
                )));
            }
            args.push("--env".into());
            args.push(format!("{key}={value}"));
        }
        // Every step runs under the image's `bounded` wrapper (PID 1), which kills it from inside
        // the container even when this worker is gone (P3X-2).
        args.extend([
            "--entrypoint".into(),
            BOUNDED.into(),
            self.image_id.clone(),
            self.container_seconds().to_string(),
            spec.entrypoint.unwrap_or(NODE).to_owned(),
        ]);
        Ok(args)
    }
}

/// Removes the container on every exit path (also on early returns and panics).
struct ContainerGuard<'a> {
    docker: &'a Path,
    name: &'a str,
    /// Set once [`ContainerGuard::remove`] confirmed the container is gone.
    removed: bool,
}

impl ContainerGuard<'_> {
    fn kill(&self) {
        let _ignored = docker_status(self.docker, &["kill", "--signal", "KILL", self.name]);
    }

    /// `docker rm -f`, then checks that no container with the name is left.
    fn remove(&mut self) -> Result<(), SandboxError> {
        let filter = format!("name=^{}$", self.name);
        for _ in 0..20 {
            let _ignored = docker_status(self.docker, &["rm", "-f", self.name]);
            match docker_output(self.docker, &["ps", "-aq", "--filter", &filter]) {
                Ok(listed) if listed.trim().is_empty() => {
                    self.removed = true;
                    return Ok(());
                }
                _ => thread::sleep(Duration::from_millis(250)),
            }
        }
        Err(SandboxError::Leftover(self.name.to_owned()))
    }
}

impl Drop for ContainerGuard<'_> {
    fn drop(&mut self) {
        if !self.removed {
            let _ignored = docker_status(self.docker, &["rm", "-f", self.name]);
        }
    }
}

impl std::fmt::Debug for ContainerGuard<'_> {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("ContainerGuard")
            .field("name", &self.name)
            .finish()
    }
}

/// `type=bind,src=…,dst=…[,readonly]`. Paths with characters that would break the mount
/// syntax are refused (the worker only passes its own temp directories).
fn bind_mount(source: &Path, target: &str, readonly: bool) -> Result<String, SandboxError> {
    let source = source
        .to_str()
        .filter(|s| s.starts_with('/') && !s.contains([',', '=', '"', '\n']))
        .ok_or_else(|| SandboxError::Io("work directory path cannot be mounted".into()))?;
    let mut mount = format!("type=bind,src={source},dst={target}");
    if readonly {
        mount.push_str(",readonly");
    }
    Ok(mount)
}

/// The non-root build user: the worker's own ids (so it can remove whatever the build wrote),
/// or 65532 when the worker runs as root.
fn build_user() -> (u32, u32) {
    #[cfg(unix)]
    {
        let uid = rustix::process::getuid().as_raw();
        let gid = rustix::process::getgid().as_raw();
        if uid != 0 {
            return (uid, gid);
        }
    }
    (FALLBACK_UID, FALLBACK_UID)
}

/// Parses `docker inspect --format '{{.State.StartedAt}} {{.State.ExitCode}}'`: `None` when the
/// container never started (`StartedAt` is Go's zero time) or the text is not that.
fn classify_state(state: &str) -> Option<Exit> {
    let (started_at, code) = state.trim().split_once(' ')?;
    if started_at.is_empty() || started_at.starts_with("0001-01-01") {
        return None;
    }
    code.parse().ok().map(Exit::Code)
}

/// How waiting for a child ended.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Waited {
    Exited(ExitStatus),
    /// Past the deadline (or the child's state could not be read): still running.
    Deadline,
    Cancelled,
}

/// Waits until the child exits, `deadline` passes or `cancel` is set.
fn wait_until(child: &mut Child, deadline: Instant, cancel: Option<&AtomicBool>) -> Waited {
    let mut pause = Duration::from_millis(5);
    loop {
        match child.try_wait() {
            Ok(Some(status)) => return Waited::Exited(status),
            Ok(None) => {}
            Err(_) => return Waited::Deadline,
        }
        if cancel.is_some_and(|cancel| cancel.load(Ordering::SeqCst)) {
            return Waited::Cancelled;
        }
        let now = Instant::now();
        if now >= deadline {
            return Waited::Deadline;
        }
        thread::sleep(pause.min(deadline - now));
        pause = (pause * 2).min(Duration::from_millis(50));
    }
}

type Capture = thread::JoinHandle<Vec<u8>>;

/// Reads a pipe to the end on a thread, keeping at most `limit` bytes.
fn capture(mut pipe: impl std::io::Read + Send + 'static, limit: usize) -> Capture {
    thread::spawn(move || {
        let mut kept = Vec::new();
        let mut buffer = [0u8; 8192];
        loop {
            match pipe.read(&mut buffer) {
                Ok(0) | Err(_) => break,
                Ok(n) => {
                    let room = limit.saturating_sub(kept.len());
                    kept.extend_from_slice(&buffer[..n.min(room)]);
                }
            }
        }
        kept
    })
}

fn join_capture(handle: Capture) -> String {
    handle
        .join()
        .map(|bytes| String::from_utf8_lossy(&bytes).into_owned())
        .unwrap_or_default()
}

/// Runs a Docker CLI command (with a timeout) and returns its stdout.
fn docker_output(docker: &Path, args: &[&str]) -> Result<String, SandboxError> {
    let mut child = Command::new(docker)
        .args(args)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(|e| SandboxError::Docker(format!("cannot start docker: {e}")))?;
    let stdout = child.stdout.take().map(|pipe| capture(pipe, 64 * 1024));
    let stderr = child.stderr.take().map(|pipe| capture(pipe, 4096));
    let status = wait_until(&mut child, Instant::now() + DOCKER_CONTROL_TIMEOUT, None);
    let status = match status {
        Waited::Exited(status) => status,
        Waited::Deadline | Waited::Cancelled => {
            let _ignored = child.kill();
            let _ignored = child.wait();
            return Err(SandboxError::Docker(format!(
                "`docker {}` timed out",
                args[0]
            )));
        }
    };
    let stdout = stdout.map(join_capture).unwrap_or_default();
    let stderr = stderr.map(join_capture).unwrap_or_default();
    if status.success() {
        Ok(stdout)
    } else {
        Err(SandboxError::Docker(format!(
            "`docker {}` failed: {}",
            args[0],
            sanitize_message(&stderr)
        )))
    }
}

fn docker_status(docker: &Path, args: &[&str]) -> Result<(), SandboxError> {
    docker_output(docker, args).map(drop)
}

fn is_digest(text: &str) -> bool {
    text.strip_prefix("sha256:").is_some_and(|hex| {
        hex.len() == 64 && hex.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
    })
}

/// `bytes` random bytes from the OS, as lower-case hex.
pub(crate) fn random_hex(bytes: usize) -> Result<String, SandboxError> {
    let mut buffer = vec![0u8; bytes];
    std::fs::File::open("/dev/urandom")
        .and_then(|mut f| f.read_exact(&mut buffer))
        .map_err(|e| SandboxError::Io(format!("randomness: {e}")))?;
    Ok(buffer.iter().map(|b| format!("{b:02x}")).collect())
}

fn set_mode(path: &Path, mode: u32) -> Result<(), SandboxError> {
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt as _;
        std::fs::set_permissions(path, std::fs::Permissions::from_mode(mode))
            .map_err(|e| SandboxError::Io(format!("permissions: {e}")))?;
    }
    #[cfg(not(unix))]
    let _ = (path, mode);
    Ok(())
}

/// A fresh output directory for one run, removed on drop.
#[derive(Debug)]
pub struct OutputDir {
    parent: tempfile::TempDir,
    out: PathBuf,
}

impl OutputDir {
    /// `<tmp>/p3b-out-*/out`: `0777` so the build user can write it, inside a `0700` parent so
    /// nobody else on the host can reach it, with the given empty subdirectories.
    ///
    /// # Errors
    ///
    /// Local I/O.
    pub fn new(subdirs: &[&str]) -> Result<Self, SandboxError> {
        let io = |e: std::io::Error| SandboxError::Io(format!("output directory: {e}"));
        let parent = tempfile::Builder::new()
            .prefix("p3b-out-")
            .tempdir()
            .map_err(io)?;
        let out = parent.path().join("out");
        std::fs::create_dir(&out).map_err(io)?;
        set_mode(&out, 0o777)?;
        for sub in subdirs {
            let dir = out.join(sub);
            std::fs::create_dir(&dir).map_err(io)?;
            set_mode(&dir, 0o777)?;
        }
        Ok(Self { parent, out })
    }

    /// The directory to mount at `/out`.
    #[must_use]
    pub fn path(&self) -> &Path {
        &self.out
    }
}

impl Drop for OutputDir {
    fn drop(&mut self) {
        // The build may have removed permissions from directories it owns (same uid), at any
        // depth: remove the tree with a walk that restores them and never follows a link.
        if let Err(error) = remove_tree(self.parent.path()) {
            tracing::error!(
                path = %self.parent.path().display(),
                %error,
                "a build's output directory could not be removed; it stays on the worker's disk"
            );
        }
    }
}

/// Removes the directory tree at `path` (P3X-5): depth-unlimited and without recursion, holding
/// one directory descriptor at a time. Every directory is opened with
/// `O_DIRECTORY | O_NOFOLLOW` relative to its parent's descriptor and made `0700` (`fchmod`)
/// before it is read; entries are classified with `lstat` semantics (`AT_SYMLINK_NOFOLLOW`), so
/// a symlink is unlinked, never followed. The walk returns to a parent through its `..` entry.
///
/// The tree is static (the container that wrote it has exited and been removed), so the
/// `chmodat` of a directory that its owner made unreadable (after `lstat` confirmed it is a
/// directory) does not race with a swap for a link.
///
/// # Errors
///
/// The first I/O error; whatever could be removed is gone.
pub fn remove_tree(path: &Path) -> std::io::Result<()> {
    #[cfg(unix)]
    {
        remove_tree_unix(path)
    }
    #[cfg(not(unix))]
    {
        std::fs::remove_dir_all(path)
    }
}

#[cfg(unix)]
fn remove_tree_unix(path: &Path) -> std::io::Result<()> {
    use rustix::fs::{AtFlags, CWD, Mode};

    let owner_only = Mode::RWXU;
    match rustix::fs::statat(CWD, path, AtFlags::SYMLINK_NOFOLLOW) {
        Ok(stat) if is_dir(&stat) => {}
        Ok(_) => return std::fs::remove_file(path),
        Err(rustix::io::Errno::NOENT) => return Ok(()),
        Err(error) => return Err(error.into()),
    }
    let mut dir = open_dir(CWD, path)?;
    let mut names: Vec<std::ffi::CString> = Vec::new();
    loop {
        rustix::fs::fchmod(&dir, owner_only)?;
        if let Some(child) = clear_files(&dir)? {
            let next = open_dir(&dir, child.as_c_str())?;
            names.push(child);
            dir = next;
            continue;
        }
        let Some(name) = names.pop() else {
            break;
        };
        let parent = open_dir(&dir, c"..")?;
        rustix::fs::unlinkat(&parent, name.as_c_str(), AtFlags::REMOVEDIR)?;
        dir = parent;
    }
    drop(dir);
    std::fs::remove_dir(path)
}

#[cfg(unix)]
fn is_dir(stat: &rustix::fs::Stat) -> bool {
    rustix::fs::FileType::from_raw_mode(stat.st_mode) == rustix::fs::FileType::Directory
}

/// Opens directory `name` under `parent` without following a link. A directory its owner made
/// unreadable is made `0700` first (`lstat` checks it is a directory).
#[cfg(unix)]
fn open_dir<P: rustix::path::Arg + Copy>(
    parent: impl rustix::fd::AsFd + Copy,
    name: P,
) -> std::io::Result<rustix::fd::OwnedFd> {
    use rustix::fs::{AtFlags, Mode, OFlags};

    let flags = OFlags::RDONLY | OFlags::DIRECTORY | OFlags::NOFOLLOW | OFlags::CLOEXEC;
    match rustix::fs::openat(parent, name, flags, Mode::empty()) {
        Err(rustix::io::Errno::ACCESS) => {
            let stat = rustix::fs::statat(parent, name, AtFlags::SYMLINK_NOFOLLOW)?;
            if !is_dir(&stat) {
                return Err(rustix::io::Errno::NOTDIR.into());
            }
            rustix::fs::chmodat(parent, name, Mode::RWXU, AtFlags::empty())?;
            Ok(rustix::fs::openat(parent, name, flags, Mode::empty())?)
        }
        other => Ok(other?),
    }
}

/// Unlinks every non-directory entry of `dir` (links included, never followed) and returns the
/// name of one subdirectory, if any is left.
#[cfg(unix)]
fn clear_files(dir: &rustix::fd::OwnedFd) -> std::io::Result<Option<std::ffi::CString>> {
    use rustix::fs::AtFlags;

    let mut subdirectory = None;
    for entry in rustix::fs::Dir::read_from(dir)? {
        let entry = entry?;
        let name = entry.file_name();
        if name == c"." || name == c".." {
            continue;
        }
        let stat = rustix::fs::statat(dir, name, AtFlags::SYMLINK_NOFOLLOW)?;
        if is_dir(&stat) {
            if subdirectory.is_none() {
                subdirectory = Some(name.to_owned());
            }
        } else {
            rustix::fs::unlinkat(dir, name, AtFlags::empty())?;
        }
    }
    Ok(subdirectory)
}

/// Collects the build's output: exactly the `expected` relative paths, each a regular file.
///
/// The container has exited and been removed, so the tree is static. It is walked without
/// following symlinks (every directory is checked with `lstat` before it is entered, files are
/// opened with `O_NOFOLLOW` and checked on the descriptor), and refused on: a symlink, a hard
/// link (`nlink > 1`), a special file, an unexpected or missing name, more than
/// [`OutputLimits::max_entries`] entries, nesting deeper than [`OutputLimits::max_depth`], or
/// a file or total size over the caps.
///
/// # Errors
///
/// Every violation found, as `output.*` diagnostics (names sanitized).
pub fn collect_output(
    out: &Path,
    expected: &BTreeSet<String>,
    limits: OutputLimits,
) -> Result<BTreeMap<String, Vec<u8>>, Vec<Diagnostic>> {
    let mut found = BTreeMap::new();
    let mut errors = Vec::new();
    let mut entries = 0usize;
    let mut total = 0u64;
    let mut stack = vec![(out.to_path_buf(), String::new(), 0usize)];
    while let Some((dir, prefix, depth)) = stack.pop() {
        let listing = match std::fs::read_dir(&dir) {
            Ok(listing) => listing,
            Err(e) => {
                errors.push(Diagnostic::error(
                    "output.unreadable",
                    format!("cannot list the output: {}", e.kind()),
                ));
                continue;
            }
        };
        for entry in listing {
            entries += 1;
            if entries > limits.max_entries {
                errors.push(Diagnostic::error(
                    "output.too_many_files",
                    format!("the build wrote more than {} entries", limits.max_entries),
                ));
                return Err(errors);
            }
            let Ok(entry) = entry else { continue };
            let name = entry.file_name();
            let Some(name) = name.to_str() else {
                errors.push(Diagnostic::error(
                    "output.unexpected",
                    "an output name is not UTF-8",
                ));
                continue;
            };
            let rel = if prefix.is_empty() {
                name.to_owned()
            } else {
                format!("{prefix}/{name}")
            };
            let path = entry.path();
            let metadata = match std::fs::symlink_metadata(&path) {
                Ok(metadata) => metadata,
                Err(e) => {
                    errors.push(
                        Diagnostic::error(
                            "output.unreadable",
                            format!("cannot stat: {}", e.kind()),
                        )
                        .in_file(&rel),
                    );
                    continue;
                }
            };
            let kind = metadata.file_type();
            if kind.is_symlink() {
                errors.push(
                    Diagnostic::error("output.symlink", "the build wrote a symlink").in_file(&rel),
                );
            } else if kind.is_dir() {
                if depth + 1 > limits.max_depth {
                    errors.push(
                        Diagnostic::error("output.too_deep", "the build wrote nested directories")
                            .in_file(&rel),
                    );
                } else {
                    stack.push((path, rel, depth + 1));
                }
            } else if !kind.is_file() {
                errors.push(
                    Diagnostic::error("output.special_file", "the build wrote a special file")
                        .in_file(&rel),
                );
            } else if link_count(&metadata) > 1 {
                errors.push(
                    Diagnostic::error("output.hardlink", "the build wrote a hard link")
                        .in_file(&rel),
                );
            } else if !expected.contains(&rel) {
                errors.push(
                    Diagnostic::error("output.unexpected", "the build wrote an unexpected file")
                        .in_file(&rel),
                );
            } else if metadata.len() > limits.max_file_bytes {
                errors.push(
                    Diagnostic::error(
                        "output.too_large",
                        format!(
                            "{} bytes, at most {} are allowed",
                            metadata.len(),
                            limits.max_file_bytes
                        ),
                    )
                    .in_file(&rel),
                );
            } else {
                total = total.saturating_add(metadata.len());
                if total > limits.max_total_bytes {
                    errors.push(Diagnostic::error(
                        "output.too_large",
                        format!("more than {} bytes of output", limits.max_total_bytes),
                    ));
                    return Err(errors);
                }
                match read_regular(&path, &metadata, limits.max_file_bytes) {
                    Ok(bytes) => {
                        found.insert(rel, bytes);
                    }
                    Err(message) => {
                        errors.push(Diagnostic::error("output.unreadable", message).in_file(&rel))
                    }
                }
            }
        }
    }
    for missing in expected.iter().filter(|path| !found.contains_key(*path)) {
        if errors.is_empty() {
            errors.push(
                Diagnostic::error("output.missing", "the build did not produce this file")
                    .in_file(missing),
            );
        }
    }
    if errors.is_empty() {
        Ok(found)
    } else {
        Err(errors)
    }
}

/// Reads a file already `lstat`ed as regular, checking the descriptor is the same file.
fn read_regular(path: &Path, expected: &std::fs::Metadata, max: u64) -> Result<Vec<u8>, String> {
    let file =
        crate::source::open_no_follow(path).map_err(|e| format!("cannot open: {}", e.kind()))?;
    let opened = file
        .metadata()
        .map_err(|e| format!("cannot stat: {}", e.kind()))?;
    if !opened.is_file() || !same_file(expected, &opened) || link_count(&opened) > 1 {
        return Err("changed while it was read".into());
    }
    let mut bytes = Vec::new();
    file.take(max + 1)
        .read_to_end(&mut bytes)
        .map_err(|e| format!("cannot read: {}", e.kind()))?;
    if bytes.len() as u64 > max {
        return Err(format!("larger than {max} bytes"));
    }
    Ok(bytes)
}

#[cfg(unix)]
fn link_count(metadata: &std::fs::Metadata) -> u64 {
    use std::os::unix::fs::MetadataExt as _;
    metadata.nlink()
}

#[cfg(not(unix))]
fn link_count(_metadata: &std::fs::Metadata) -> u64 {
    1
}

#[cfg(unix)]
fn same_file(a: &std::fs::Metadata, b: &std::fs::Metadata) -> bool {
    use std::os::unix::fs::MetadataExt as _;
    a.dev() == b.dev() && a.ino() == b.ino()
}

#[cfg(not(unix))]
fn same_file(a: &std::fs::Metadata, b: &std::fs::Metadata) -> bool {
    a.len() == b.len()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn expected(paths: &[&str]) -> BTreeSet<String> {
        paths.iter().map(|p| (*p).to_owned()).collect()
    }

    /// P3X-5: removal goes as deep as the build nested, restores permissions the build took
    /// away at any depth, and unlinks symlinks without following them.
    #[cfg(unix)]
    #[test]
    fn output_dirs_are_removed_at_any_depth_without_following_links() {
        use std::os::unix::fs::PermissionsExt as _;
        let outside = tempfile::tempdir().unwrap();
        std::fs::write(outside.path().join("keep"), b"not the build's").unwrap();
        let mode = |path: &Path| std::fs::metadata(path).unwrap().permissions().mode() & 0o777;
        let outside_mode = mode(outside.path());
        let dir = OutputDir::new(&[]).unwrap();
        let parent = dir.path().parent().unwrap().to_path_buf();
        let mut deep = dir.path().to_path_buf();
        for i in 0..200 {
            deep.push(format!("d{i}"));
            std::fs::create_dir(&deep).unwrap();
            if i % 50 == 0 {
                std::os::unix::fs::symlink(outside.path(), deep.join("link")).unwrap();
                std::fs::write(deep.join("f"), b"x").unwrap();
            }
        }
        // Locked directories along the way: read-only, and one with no permissions at all.
        let locked = dir.path().join("d0/d1/d2");
        std::fs::set_permissions(&deep, std::fs::Permissions::from_mode(0o500)).unwrap();
        std::fs::set_permissions(&locked, std::fs::Permissions::from_mode(0o000)).unwrap();
        drop(dir);
        assert!(!parent.exists(), "{} was left behind", parent.display());
        assert!(outside.path().join("keep").exists(), "a link was followed");
        assert_eq!(
            mode(outside.path()),
            outside_mode,
            "the link target's mode was changed"
        );
    }

    #[cfg(unix)]
    #[test]
    fn output_is_collected_strictly() {
        let dir = OutputDir::new(&["hooks"]).unwrap();
        let out = dir.path();
        std::fs::write(out.join("hooks/a.wasm"), b"wasm").unwrap();
        let files =
            collect_output(out, &expected(&["hooks/a.wasm"]), OutputLimits::default()).unwrap();
        assert_eq!(files["hooks/a.wasm"], b"wasm");

        // Missing file.
        let errors = collect_output(
            out,
            &expected(&["hooks/a.wasm", "hooks/b.wasm"]),
            OutputLimits::default(),
        )
        .unwrap_err();
        assert_eq!(errors[0].code, "output.missing");

        // Symlink, hard link, unexpected file, nested directory, FIFO.
        std::os::unix::fs::symlink("/etc/passwd", out.join("hooks/link.wasm")).unwrap();
        std::fs::hard_link(out.join("hooks/a.wasm"), out.join("hooks/hard.wasm")).unwrap();
        std::fs::write(out.join("extra.txt"), b"x").unwrap();
        std::fs::create_dir_all(out.join("hooks/x/y")).unwrap();
        assert!(
            Command::new("mkfifo")
                .arg(out.join("fifo"))
                .status()
                .unwrap()
                .success()
        );
        let errors =
            collect_output(out, &expected(&["hooks/a.wasm"]), OutputLimits::default()).unwrap_err();
        let mut codes: Vec<_> = errors.iter().map(|d| d.code.as_str()).collect();
        codes.sort_unstable();
        codes.dedup();
        assert_eq!(
            codes,
            [
                "output.hardlink",
                "output.special_file",
                "output.symlink",
                "output.too_deep",
                "output.unexpected"
            ]
        );
    }

    #[cfg(unix)]
    #[test]
    fn output_caps_apply() {
        let dir = OutputDir::new(&[]).unwrap();
        let out = dir.path();
        for i in 0..10 {
            std::fs::write(out.join(format!("f{i}")), b"x").unwrap();
        }
        let limits = OutputLimits {
            max_entries: 5,
            ..OutputLimits::default()
        };
        let errors = collect_output(out, &expected(&[]), limits).unwrap_err();
        assert!(errors.iter().any(|d| d.code == "output.too_many_files"));

        let dir = OutputDir::new(&[]).unwrap();
        let out = dir.path();
        std::fs::write(out.join("big.wasm"), vec![0u8; 2048]).unwrap();
        let limits = OutputLimits {
            max_file_bytes: 1024,
            ..OutputLimits::default()
        };
        let errors = collect_output(out, &expected(&["big.wasm"]), limits).unwrap_err();
        assert_eq!(errors[0].code, "output.too_large");
    }

    #[test]
    fn mount_paths_are_checked() {
        assert!(bind_mount(Path::new("/tmp/a,b"), "/src", true).is_err());
        assert!(bind_mount(Path::new("relative"), "/src", true).is_err());
        assert_eq!(
            bind_mount(Path::new("/tmp/x"), "/src", true).unwrap(),
            "type=bind,src=/tmp/x,dst=/src,readonly"
        );
    }
}
