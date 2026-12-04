//! Docker plumbing: the container guard, mounts, the build user, waiting, output capture and
//! Docker CLI calls.

use std::io::Read as _;
use std::path::Path;
use std::process::{Child, Command, ExitStatus, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::thread;
use std::time::{Duration, Instant};

use super::config::{Exit, SandboxError};
use super::{DOCKER_CONTROL_TIMEOUT, FALLBACK_UID};
use crate::diag::sanitize_message;

/// Removes the container on every exit path (also on early returns and panics).
pub(super) struct ContainerGuard<'a> {
    pub(super) docker: &'a Path,
    pub(super) name: &'a str,
    /// Set once [`ContainerGuard::remove`] confirmed the container is gone.
    pub(super) removed: bool,
}

impl ContainerGuard<'_> {
    pub(super) fn kill(&self) {
        let _ignored = docker_status(self.docker, &["kill", "--signal", "KILL", self.name]);
    }

    /// `docker rm -f`, then checks that no container with the name is left.
    pub(super) fn remove(&mut self) -> Result<(), SandboxError> {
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
pub(super) fn bind_mount(
    source: &Path,
    target: &str,
    readonly: bool,
) -> Result<String, SandboxError> {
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
pub(super) fn build_user() -> (u32, u32) {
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
pub(super) fn classify_state(state: &str) -> Option<Exit> {
    let (started_at, code) = state.trim().split_once(' ')?;
    if started_at.is_empty() || started_at.starts_with("0001-01-01") {
        return None;
    }
    code.parse().ok().map(Exit::Code)
}

/// How waiting for a child ended.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum Waited {
    Exited(ExitStatus),
    /// Past the deadline (or the child's state could not be read): still running.
    Deadline,
    Cancelled,
}

/// Waits until the child exits, `deadline` passes or `cancel` is set.
pub(super) fn wait_until(
    child: &mut Child,
    deadline: Instant,
    cancel: Option<&AtomicBool>,
) -> Waited {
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
pub(super) fn capture(mut pipe: impl std::io::Read + Send + 'static, limit: usize) -> Capture {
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

pub(super) fn join_capture(handle: Capture) -> String {
    handle
        .join()
        .map(|bytes| String::from_utf8_lossy(&bytes).into_owned())
        .unwrap_or_default()
}

/// Runs a Docker CLI command (with a timeout) and returns its stdout.
pub(super) fn docker_output(docker: &Path, args: &[&str]) -> Result<String, SandboxError> {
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

pub(super) fn docker_status(docker: &Path, args: &[&str]) -> Result<(), SandboxError> {
    docker_output(docker, args).map(drop)
}

pub(super) fn is_digest(text: &str) -> bool {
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

pub(super) fn set_mode(path: &Path, mode: u32) -> Result<(), SandboxError> {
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

#[cfg(test)]
mod tests {
    use super::*;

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
