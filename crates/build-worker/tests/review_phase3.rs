//! P3-X security review of Phase 3: the build worker. See `docs/phase3/security-review.md`.
//!
//! Each test asserts the property the review expected and names its finding (`P3X-n`); they
//! failed before H7 fixed the findings and are regression tests now. The Docker-backed ones
//! also need `EACHFORM_BUILD_WORKER_DOCKER_TESTS=1` and the build image
//! (`mise run build-worker:image`), like `hostile.rs`; `mise run build-worker:test` runs them.
#![allow(
    clippy::expect_used,
    clippy::panic,
    clippy::unwrap_used,
    reason = "integration tests; clippy.toml's allow-*-in-tests only covers #[test] fns"
)]

mod support;

use std::process::{Command, Stdio};
use std::time::{Duration, Instant};

use eachform_build_worker::sandbox::{
    BuildSandbox, CONTAINER_LABEL, Exit, IN_CONTAINER_GRACE, OutputDir, RunSpec, SandboxConfig,
};
use support::{docker_tests, label, repo, sandbox_config};

/// P3X-5: a build that nests directories more than eight levels below `/out` and removes
/// its own write permission from the deepest one (the build user is the worker's uid) leaves
/// the whole `p3b-out-*` directory on the host: `make_removable` stops at depth 8 and
/// `TempDir`'s drop ignores the failed removal. Every such build adds up to the run's `/out`
/// bytes on the worker's disk, for good.
#[cfg(unix)]
#[test]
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
/// worker's own wall clock kills it. When the worker process dies first (SIGKILL after a deploy's
/// stop grace period, OOM kill, crash), the container must still end by itself: every step runs
/// under the image's `bounded` wrapper (`timeout --signal=KILL` as PID 1, the worker's limit plus
/// `IN_CONTAINER_GRACE`) with `RLIMIT_CPU`. The CLI's `build` labels its containers
/// `build-<uuid>`; this test rewrites every label value to its own through a `docker` wrapper on
/// `PATH`, so it only ever touches its own containers.
#[test]
fn a_killed_worker_leaves_no_build_container_running() {
    if !docker_tests() {
        return;
    }
    let label = label("p3x-orphan");
    let work = tempfile::tempdir().unwrap();

    // A `docker` that rewrites the worker's label value to ours.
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
            "#!/bin/sh\nfor a do\n  shift\n  case \"$a\" in {CONTAINER_LABEL}=*) a=\"{CONTAINER_LABEL}={label}\";; esac\n  set -- \"$@\" \"$a\"\ndone\nexec {real} \"$@\"\n"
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
        "import { defineGuard } from '@eachform/guest';\nwhile (true) {}\nexport const guard = defineGuard(() => ({ allowed: true }));\n",
    );
    let src = work.path().join("source.json");
    std::fs::write(&src, source.to_canonical_json().unwrap()).unwrap();
    let contract =
        repo().join("apps/reference-field-service/eachform/contracts/fieldservice.contract.json");
    let path = format!(
        "{}:{}",
        bin.display(),
        std::env::var("PATH").unwrap_or_default()
    );
    // The worker's own limit; the container's is this plus IN_CONTAINER_GRACE.
    let timeout = Duration::from_secs(20);
    let mut worker = Command::new(env!("CARGO_BIN_EXE_eachform-build-worker"))
        .arg("build")
        .arg("--src")
        .arg(&src)
        .arg("--contract")
        .arg(&contract)
        .arg("--out")
        .arg(work.path().join("out"))
        .args(["--timeout-secs", &timeout.as_secs().to_string()])
        .arg("--no-reproducibility-check")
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

    // The worker dies without running its destructors. The container must end by itself
    // within its own limit (a ceiling for "not hung", not a latency claim).
    worker.kill().unwrap();
    worker.wait().unwrap();
    let ceiling = Instant::now() + timeout + IN_CONTAINER_GRACE + support::NOT_HUNG;
    let mut left = running(&label);
    while !left.is_empty() && Instant::now() < ceiling {
        std::thread::sleep(Duration::from_millis(500));
        left = running(&label);
    }
    remove_all(&label);
    assert!(
        left.is_empty(),
        "build containers still running after the worker died: {left:?}"
    );
}

/// P3X-2: a worker removes its own leftover containers (running or not) at start-up, and only
/// those: containers of other labels are untouched.
#[test]
fn a_restarted_worker_sweeps_its_leftover_containers() {
    if !docker_tests() {
        return;
    }
    let ours = label("p3x-sweep");
    let other = label("p3x-sweep-other");
    let create = |label: &str| {
        let output = Command::new("docker")
            .args(["create", "--label"])
            .arg(format!("{CONTAINER_LABEL}={label}"))
            .args(["--network", "none", "eachform-build-worker:dev", "-e", "0"])
            .output()
            .unwrap();
        assert!(output.status.success(), "{output:?}");
    };
    create(&ours);
    create(&ours);
    create(&other);
    let all = |label: &str| {
        let output = Command::new("docker")
            .args(["ps", "-aq", "--filter"])
            .arg(format!("label={CONTAINER_LABEL}={label}"))
            .output()
            .unwrap();
        String::from_utf8(output.stdout)
            .unwrap()
            .split_whitespace()
            .count()
    };
    let sandbox = BuildSandbox::new(sandbox_config(&ours, Duration::from_secs(60))).unwrap();
    let removed = sandbox.sweep();
    let (left, other_left) = (all(&ours), all(&other));
    remove_all(&ours);
    remove_all(&other);
    assert_eq!(removed.unwrap(), 2);
    assert_eq!((left, other_left), (0, 1));
}

/// P3X-10: `classify` mapped exit codes 125-127 to `Exit::Docker` (infrastructure), but
/// attached `docker run` passes the container's own exit code through. The sandbox now creates
/// the container and starts it attached, and takes a started container's code from
/// `docker inspect`. A build process that
/// exits 126 is therefore an infrastructure error: the lease loop abandons the build without a
/// report and management re-leases it until `max_attempts`, burning worker time each round.
#[test]
fn a_container_exit_code_of_126_is_the_builds_own() {
    if !docker_tests() {
        return;
    }
    let label = label("p3x-exit");
    let sandbox = BuildSandbox::new(SandboxConfig {
        ..sandbox_config(&label, Duration::from_secs(60))
    })
    .unwrap();
    let exits: Vec<Exit> = ["125", "126", "127"]
        .iter()
        .map(|code| {
            let script = format!("process.exit({code})");
            sandbox
                .run(&RunSpec {
                    args: &["-e", &script],
                    ..RunSpec::default()
                })
                .unwrap()
                .exit
        })
        .collect();
    remove_all(&label);
    assert_eq!(exits, [Exit::Code(125), Exit::Code(126), Exit::Code(127)]);
}

/// P3X-10, the other side: a container that never ran (here: `docker start` fails, through a
/// `docker` wrapper) is Docker's failure, not the build's.
#[test]
fn a_container_that_never_ran_is_a_docker_failure() {
    if !docker_tests() {
        return;
    }
    let label = label("p3x-never-ran");
    let work = tempfile::tempdir().unwrap();
    let real = Command::new("sh")
        .args(["-c", "command -v docker"])
        .output()
        .unwrap();
    let real = String::from_utf8(real.stdout).unwrap().trim().to_owned();
    // `docker start` fails while the marker file exists.
    let marker = work.path().join("fail-start");
    let wrapper = work.path().join("docker");
    std::fs::write(
        &wrapper,
        format!(
            "#!/bin/sh\nif [ \"$1\" = start ] && [ -e '{}' ]; then echo 'Error response from daemon: refused' >&2; exit 1; fi\nexec {real} \"$@\"\n",
            marker.display()
        ),
    )
    .unwrap();
    {
        use std::os::unix::fs::PermissionsExt as _;
        std::fs::set_permissions(&wrapper, std::fs::Permissions::from_mode(0o755)).unwrap();
    }
    let sandbox = BuildSandbox::new(SandboxConfig {
        docker: wrapper,
        ..sandbox_config(&label, Duration::from_secs(60))
    })
    .unwrap();
    let run = |code: &str| {
        let script = format!("process.exit({code})");
        sandbox
            .run(&RunSpec {
                args: &["-e", &script],
                ..RunSpec::default()
            })
            .unwrap()
            .exit
    };
    let ran = run("1");
    std::fs::write(&marker, b"").unwrap();
    let never_ran = run("0");
    remove_all(&label);
    assert_eq!(ran, Exit::Code(1), "a started container's own code");
    assert_eq!(never_ran, Exit::Docker(1), "a container that never started");
}
