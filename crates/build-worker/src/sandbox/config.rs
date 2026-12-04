//! Container settings, output caps and the types of one run.

use std::path::{Path, PathBuf};
use std::sync::atomic::AtomicBool;
use std::time::Duration;

use eachform_protocol::MAX_BLOB_BYTES;
use serde::Deserialize;

use super::DEFAULT_IMAGE;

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
    ///
    /// [`CONTAINER_LABEL`]: super::CONTAINER_LABEL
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
            // The protocol's blob cap (also the runtime's module cap): a larger file could never
            // be uploaded or loaded.
            max_file_bytes: MAX_BLOB_BYTES,
            max_total_bytes: 2 * MAX_BLOB_BYTES,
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

/// Versions recorded in the image (`/opt/eachform/toolchain.json`) plus its id.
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
    ///
    /// [`COMPILE_SECCOMP`]: super::COMPILE_SECCOMP
    pub deterministic: bool,
    /// Set to kill the container early.
    pub cancel: Option<&'a AtomicBool>,
}
