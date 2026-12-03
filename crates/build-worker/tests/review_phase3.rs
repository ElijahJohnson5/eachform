//! P3-X security review of Phase 3: the build worker. See `docs/phase3/security-review.md`.
//!
//! `#[ignore]`d tests assert the property the review expected and fail today; each names its
//! finding (`P3X-n`). The Docker-backed ones also need `ADAPTIVE_BUILD_WORKER_DOCKER_TESTS=1` and
//! the build image (`mise run build-worker:image`), like `hostile.rs`. Run them with
//! `ADAPTIVE_BUILD_WORKER_DOCKER_TESTS=1 cargo nextest run -p adaptive-build-worker --test review_phase3 --run-ignored only`.
#![allow(
    clippy::expect_used,
    clippy::panic,
    clippy::unwrap_used,
    reason = "integration tests; clippy.toml's allow-*-in-tests only covers #[test] fns"
)]

mod support;

use std::process::{Command, Stdio};
use std::time::{Duration, Instant};

use adaptive_build_worker::sandbox::{
    BuildSandbox, CONTAINER_LABEL, Exit, OutputDir, RunSpec, SandboxConfig,
};
use support::{docker_tests, label, repo, sandbox_config};

/// P3X-5: a build that nests directories more than eight levels below `/out` and removes
/// its own write permission from the deepest one (the build user is the worker's uid) leaves
/// the whole `p3b-out-*` directory on the host: `make_removable` stops at depth 8 and
/// `TempDir`'s drop ignores the failed removal. Every such build adds up to the run's `/out`
/// bytes on the worker's disk, for good.
#[cfg(unix)]
#[test]
#[ignore = "P3X-5: make_removable stops at depth 8, so a locked deep directory survives"]
fn an_output_dir_with_a_locked_deep_directory_is_removed() {
    use std::os::unix::fs::PermissionsExt as _;
    if rustix::process::getuid().is_root() {
        // Root ignores directory permissions; the worker runs builds as itself when not root.
        return;
    }
    let dir = OutputDir::new(&[]).unwrap();
    let parent = dir.path().parent().unwrap().to_path_buf();
    let deep = (0..8).fold(dir.path().to_path_buf(), |path, i| {
        path.join(format!("d{i}"))
    });
    std::fs::create_dir_all(&deep).unwrap();
    std::fs::write(deep.join("filler"), vec![0_u8; 1 << 20]).unwrap();
    std::fs::set_permissions(&deep, std::fs::Permissions::from_mode(0o500)).unwrap();
    drop(dir);

    let leaked = parent.exists();
    if leaked {
        let _ = std::fs::set_permissions(&deep, std::fs::Permissions::from_mode(0o700));
        let _ = std::fs::remove_dir_all(&parent);
    }
    assert!(!leaked, "{} was left on the host", parent.display());
}

/// The running containers with `label` (`docker ps -q`).
fn running(label: &str) -> Vec<String> {
    let output = Command::new("docker")
        .args(["ps", "-q", "--filter"])
        .arg(format!("label={CONTAINER_LABEL}={label}"))
        .output()
        .unwrap();
    String::from_utf8(output.stdout)
        .unwrap()
        .split_whitespace()
        .map(str::to_owned)
        .collect()
}

fn remove_all(label: &str) {
    let output = Command::new("docker")
        .args(["ps", "-aq", "--filter"])
        .arg(format!("label={CONTAINER_LABEL}={label}"))
        .output()
        .unwrap();
    for id in String::from_utf8(output.stdout).unwrap().split_whitespace() {
        let _ = Command::new("docker")
            .args(["rm", "-f", id])
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status();
    }
}

/// P3X-2: a guard with a top-level `while (true) {}` runs in the compile container until the
/// worker's own wall clock kills it. If the worker process dies first (SIGKILL after a deploy's
/// stop grace period, OOM kill, crash), nothing bounds the container: it keeps burning 2 CPUs and
/// 1.5 GiB, and no worker removes `dev.adaptive.build-worker` containers it did not start in
/// this process. The CLI always uses label `1`; this test rewrites it to a unique value through
/// a `docker` wrapper on `PATH`, so it only ever touches its own containers.
#[test]
#[ignore = "P3X-2: a killed worker leaves its build container running with no limit"]
fn a_killed_worker_leaves_no_build_container_running() {
    if !docker_tests() {
        return;
    }
    let label = label("p3x-orphan");
    let work = tempfile::tempdir().unwrap();

    // A `docker` that rewrites the worker's fixed label value to ours.
    let real = Command::new("sh")
        .args(["-c", "command -v docker"])
        .output()
        .unwrap();
    let real = String::from_utf8(real.stdout).unwrap().trim().to_owned();
    let bin = work.path().join("bin");
    std::fs::create_dir(&bin).unwrap();
    let wrapper = bin.join("docker");
    std::fs::write(
        &wrapper,
        format!(
            "#!/bin/sh\nfor a do\n  shift\n  if [ \"$a\" = \"{CONTAINER_LABEL}=1\" ]; then a=\"{CONTAINER_LABEL}={label}\"; fi\n  set -- \"$@\" \"$a\"\ndone\nexec {real} \"$@\"\n"
        ),
    )
    .unwrap();
    {
        use std::os::unix::fs::PermissionsExt as _;
        std::fs::set_permissions(&wrapper, std::fs::Permissions::from_mode(0o755)).unwrap();
    }

    let source = support::with_file(
        &support::example(),
        "hooks/before-complete.ts",
        "import { defineGuard } from '@adaptive/guest';\nwhile (true) {}\nexport const guard = defineGuard(() => ({ allowed: true }));\n",
    );
    let src = work.path().join("source.json");
    std::fs::write(&src, source.to_canonical_json().unwrap()).unwrap();
    let contract =
        repo().join("apps/reference-field-service/adaptive/contracts/fieldservice.contract.json");
    let path = format!(
        "{}:{}",
        bin.display(),
        std::env::var("PATH").unwrap_or_default()
    );
    let mut worker = Command::new(env!("CARGO_BIN_EXE_adaptive-build-worker"))
        .arg("build")
        .arg("--src")
        .arg(&src)
        .arg("--contract")
        .arg(&contract)
        .arg("--out")
        .arg(work.path().join("out"))
        .args(["--timeout-secs", "3600", "--no-reproducibility-check"])
        .env("PATH", path)
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .unwrap();

    // Wait until one container has been running for a while: the compile step, spinning.
    let deadline = Instant::now() + Duration::from_secs(240);
    let mut seen: Option<(String, Instant)> = None;
    loop {
        assert!(
            Instant::now() < deadline,
            "no long-running compile container"
        );
        assert!(
            worker.try_wait().unwrap().is_none(),
            "the build ended early"
        );
        match (running(&label).first().cloned(), &seen) {
            (Some(id), Some((known, since))) if *known == id => {
                if since.elapsed() > Duration::from_secs(5) {
                    break;
                }
            }
            (Some(id), _) => seen = Some((id, Instant::now())),
            (None, _) => seen = None,
        }
        std::thread::sleep(Duration::from_millis(500));
    }

    // The worker dies without running its destructors.
    worker.kill().unwrap();
    worker.wait().unwrap();
    std::thread::sleep(Duration::from_secs(10));
    let left = running(&label);
    remove_all(&label);
    assert!(
        left.is_empty(),
        "build containers still running after the worker died: {left:?}"
    );
}

/// P3X-10: `classify` maps exit codes 125-127 to `Exit::Docker` (infrastructure), but
/// attached `docker run` passes the container's own exit code through. A build process that
/// exits 126 is therefore an infrastructure error: the lease loop abandons the build without a
/// report and management re-leases it until `max_attempts`, burning worker time each round.
#[test]
#[ignore = "P3X-10: a container exiting 125-127 is reported as a Docker failure"]
fn a_container_exit_code_of_126_is_the_builds_own() {
    if !docker_tests() {
        return;
    }
    let label = label("p3x-exit");
    let sandbox = BuildSandbox::new(SandboxConfig {
        ..sandbox_config(&label, Duration::from_secs(60))
    })
    .unwrap();
    let output = sandbox
        .run(&RunSpec {
            args: &["-e", "process.exit(126)"],
            ..RunSpec::default()
        })
        .unwrap();
    remove_all(&label);
    assert_eq!(output.exit, Exit::Code(126));
}
