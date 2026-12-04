//! The isolation wrapper: one fresh, locked-down Docker container per build step.
//!
//! [`BuildSandbox::run`] creates the container with `docker create` and these flags (each one is
//! justified in `docs/phase3/build-worker.md`), then runs it with `docker start --attach`:
//!
//! - a unique `--name` (`eachform-build-<random>`) and a `dev.eachform.build-worker` label whose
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

mod config;
mod container;
mod output;

pub use config::*;
pub use output::*;

use std::path::Path;
use std::process::{Command, ExitStatus, Stdio};
use std::time::{Duration, Instant};

use crate::diag::sanitize_message;
pub(crate) use container::random_hex;
use container::{
    ContainerGuard, Waited, bind_mount, build_user, capture, classify_state, docker_output,
    docker_status, is_digest, join_capture, set_mode, wait_until,
};

/// Label key on every build container (its value is [`SandboxConfig::label`]).
pub const CONTAINER_LABEL: &str = "dev.eachform.build-worker";
/// Prefix of every build container name.
pub const CONTAINER_PREFIX: &str = "eachform-build-";
/// The default image reference (`mise run build-worker:image`).
pub const DEFAULT_IMAGE: &str = "eachform-build-worker:dev";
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
const BOUNDED: &str = "/opt/eachform/bin/bounded";
/// The default step program (the image's Node.js).
const NODE: &str = "/opt/eachform/node/bin/node";
/// Environment variable `bounded` turns into `LD_PRELOAD` for the step alone.
const STEP_PRELOAD: &str = "EACHFORM_STEP_PRELOAD";
/// How much longer than the worker's own wall-clock limit a step may run inside its container
/// before the container kills it itself (the worker normally kills it first).
pub const IN_CONTAINER_GRACE: Duration = Duration::from_secs(15);

/// The compile step's seccomp profile: Docker's default (moby/profiles `seccomp/default.json` at
/// 9ee3204f0d0cfa19ca2c6a7b0fcf5a2b353954ae, Apache-2.0) with one change, `getrandom` fails with
/// `ENOSYS` (38) instead of being allowed, so callers fall back to `/dev/urandom`.
pub const COMPILE_SECCOMP: &str =
    include_str!("../../../../infra/build-worker/seccomp-compile.json");
/// libfaketime in the image.
const FAKETIME_LIBRARY: &str = "/opt/eachform/faketime/libfaketime.so.1";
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
                "require('node:fs').readFileSync('/opt/eachform/toolchain.json', 'utf8')",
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
