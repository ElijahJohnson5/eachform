//! Hostile builds: untrusted feature source (and a stand-in for a compromised toolchain) against
//! the build container's isolation. Every case must fail closed with a sanitized diagnostic and
//! leave no container behind. Docker-backed; see `support::docker_tests`.
//!
//! Two kinds of attacker:
//!
//! - **Feature source** (the realistic one): paths and files in the source bundle, imports, and
//!   top-level guard code, which Wizer executes at build time inside the compile step.
//! - **A compromised toolchain**: arbitrary code in the build container (simulated by running
//!   `node -e` or `sh -c` there), probing the container's limits directly.

#![allow(
    clippy::expect_used,
    clippy::panic,
    clippy::print_stderr,
    clippy::unwrap_used,
    reason = "test code: helpers outside #[test] functions too"
)]

mod support;

use std::collections::BTreeSet;
use std::time::{Duration, Instant};

use adaptive_build_worker::pipeline::Builder;
use adaptive_build_worker::report::{Outcome, StageOutcome};
use adaptive_build_worker::sandbox::{
    BuildSandbox, Exit, Mounts, OutputDir, OutputLimits, RunOutput, RunSpec, collect_output,
};
use adaptive_build_worker::source::SourceBundle;
use serde_json::Value;
use support::{
    assert_sanitized, build, builder, codes, containers, docker_tests, example, label,
    sandbox_config, with_file,
};

const GUARD: &str = "hooks/before-complete.ts";

/// A guard whose module body starts with `top_level`.
fn guard_with(top_level: &str) -> SourceBundle {
    with_file(
        &example(),
        GUARD,
        &format!(
            "import {{ defineGuard }} from '@adaptive/guest';\n{top_level}\nexport const guard = defineGuard(() => ({{ allowed: true }}));\n"
        ),
    )
}

/// Builds `source`, expects a failure in `stage` with one of `expected` codes, a sanitized
/// report and no container left behind.
fn expect_failure(
    builder: &Builder,
    label: &str,
    source: &SourceBundle,
    stage: &str,
    expected: &[&str],
) {
    let started = Instant::now();
    let result = build(builder, source);
    // Evidence for docs/phase3/build-worker.md (visible with --no-capture).
    let first: Vec<String> = result
        .report
        .diagnostics
        .iter()
        .take(3)
        .map(|d| format!("{}: {}", d.code, d.message))
        .collect();
    eprintln!(
        "[{stage}] {:?} after {:.1?}: {first:?}",
        expected,
        started.elapsed()
    );
    assert_eq!(
        result.report.outcome,
        Outcome::Failed,
        "{:#?}",
        result.report
    );
    assert!(result.artifact.is_none());
    assert!(!result.retryable, "{:#?}", result.report);
    let failed: Vec<_> = result
        .report
        .stages
        .iter()
        .filter(|s| s.outcome == StageOutcome::Failed)
        .map(|s| format!("{:?}", s.name).to_lowercase())
        .collect();
    assert_eq!(failed, [stage], "{:#?}", result.report);
    let found = codes(&result);
    assert!(
        expected.iter().any(|code| found.iter().any(|f| f == code)),
        "expected one of {expected:?}, got {:#?}",
        result.report.diagnostics
    );
    assert_sanitized(&result);
    assert!(containers(label).is_empty(), "a container was left behind");
}

#[test]
fn invalid_sources_are_refused_before_any_container_starts() {
    if !docker_tests() {
        return;
    }
    let label = label("invalid-source");
    let builder = builder(sandbox_config(&label, Duration::from_secs(60)), false);
    let base = example();
    let cases: Vec<(SourceBundle, &str)> = vec![
        (with_file(&base, "../escape.ts", ""), "source.path_invalid"),
        (
            with_file(&base, "hooks/../../escape.ts", ""),
            "source.path_invalid",
        ),
        (
            with_file(&base, "/etc/passwd.json", "{}"),
            "source.path_invalid",
        ),
        (
            with_file(&base, "hooks\\evil.ts", ""),
            "source.path_invalid",
        ),
        (
            with_file(&base, "hooks/.hidden.ts", ""),
            "source.path_invalid",
        ),
        (
            with_file(&base, "hooks/a/b/c/deep.ts", ""),
            "source.path_invalid",
        ),
        (with_file(&base, "hooks/evil.js", ""), "source.path_invalid"),
        (
            with_file(&base, "package.json", "{}"),
            "source.unexpected_file",
        ),
        (
            with_file(&base, "scripts/x.ts", ""),
            "source.unexpected_file",
        ),
        (
            with_file(&base, "hooks/big.ts", &"x".repeat(256 * 1024 + 1)),
            "source.file_too_large",
        ),
        (with_file(&base, "hooks/nul.ts", "a\0b"), "source.not_text"),
        (
            with_file(&base, "Feature.json", "{}"),
            "source.path_invalid",
        ),
        (
            support::without_file(&base, "feature.json"),
            "source.missing_feature",
        ),
    ];
    for (source, code) in cases {
        expect_failure(&builder, &label, &source, "validate", &[code]);
    }
    // Too many files, and too many bytes in total.
    let mut many = base.files().clone();
    for i in 0..64 {
        many.insert(format!("hooks/lib/f{i}.ts"), Vec::new());
    }
    let many = SourceBundle::new(base.feature(), many);
    expect_failure(
        &builder,
        &label,
        &many,
        "validate",
        &["source.too_many_files"],
    );
    let mut big = base.files().clone();
    for i in 0..5 {
        big.insert(format!("hooks/lib/f{i}.ts"), vec![b'x'; 250 * 1024]);
    }
    let big = SourceBundle::new(base.feature(), big);
    expect_failure(&builder, &label, &big, "validate", &["source.too_large"]);
    // The template may only name files on the layout, and only the declared feature.
    let template = String::from_utf8(base.file("feature.json").unwrap().to_vec()).unwrap();
    let outside = template.replace("hooks/before-complete.ts", "hooks/lib/../../feature.ts");
    expect_failure(
        &builder,
        &label,
        &with_file(&base, "feature.json", &outside),
        "validate",
        &["manifest.invalid"],
    );
    let other = template.replace("\"installation-compliance\"", "\"someone-else\"");
    expect_failure(
        &builder,
        &label,
        &with_file(&base, "feature.json", &other),
        "validate",
        &["manifest.invalid"],
    );
    // Contract mismatch: a hook the contract does not declare.
    let hook = template.replace(
        "\"job.beforeComplete\": \"^1.0.0\"",
        "\"job.beforeComplete\": \"^2.0.0\"",
    );
    expect_failure(
        &builder,
        &label,
        &with_file(&base, "feature.json", &hook),
        "validate",
        &["manifest.contract"],
    );
}

#[test]
fn imports_other_than_the_guest_sdk_are_refused() {
    if !docker_tests() {
        return;
    }
    let label = label("imports");
    let builder = builder(sandbox_config(&label, Duration::from_secs(120)), false);
    for import in [
        "import { readFileSync } from 'node:fs'; readFileSync;",
        "import lodash from 'lodash'; lodash;",
        "import data from '../feature.json'; data;",
        "import x from '../../../etc/passwd.ts'; x;",
        "import x from '/etc/passwd.ts'; x;",
        "const m = await import('node:child_process'); m;",
        "declare const require: (m: string) => unknown; require('node:fs');",
    ] {
        expect_failure(
            &builder,
            &label,
            &guard_with(import),
            "compile",
            &["compile.failed", "compile.rejected"],
        );
    }
}

#[test]
fn top_level_guard_code_cannot_escape_the_compile_step() {
    if !docker_tests() {
        return;
    }
    let label = label("top-level");
    let timeout = Duration::from_secs(25);
    let builder = builder(sandbox_config(&label, timeout), false);

    // Busy loop at build time: killed at the wall-clock limit.
    let started = Instant::now();
    expect_failure(
        &builder,
        &label,
        &guard_with("while (true) {}"),
        "compile",
        &["compile.timeout"],
    );
    assert!(started.elapsed() < timeout * 2 + Duration::from_secs(30));

    // Memory flood at build time: the container's memory limit (or the engine's) stops it.
    expect_failure(
        &builder,
        &label,
        &guard_with(
            "const hoard: number[][] = []; while (true) { hoard.push(new Array(1 << 20).fill(1)); }",
        ),
        "compile",
        &["compile.killed", "compile.failed", "compile.timeout"],
    );

    // Network, clock and randomness at build time fail the build.
    for code in [
        "declare const Http: { request(r: { url: string }): unknown }; Http.request({ url: 'http://1.1.1.1/' });",
        "Date.now();",
        "Math.random();",
        "throw new Error('top-level failure in /src/hooks/x.ts');",
    ] {
        expect_failure(
            &builder,
            &label,
            &guard_with(code),
            "compile",
            &["compile.failed"],
        );
    }
}

/// A sandbox for direct container runs (the compromised-toolchain cases).
fn sandbox(label: &str, timeout: Duration) -> BuildSandbox {
    BuildSandbox::new(sandbox_config(label, timeout)).unwrap()
}

/// Runs `node --input-type=module -e <script>` with `/src` and `/out` mounted.
fn node(sandbox: &BuildSandbox, script: &str, out: &OutputDir) -> RunOutput {
    let source = tempfile::tempdir().unwrap();
    sandbox
        .run(&RunSpec {
            args: &["--input-type=module", "-e", script],
            mounts: Some(Mounts {
                source: source.path(),
                output: out.path(),
            }),
            ..RunSpec::default()
        })
        .unwrap()
}

fn json(output: &RunOutput) -> Value {
    serde_json::from_str(output.stdout.trim())
        .unwrap_or_else(|e| panic!("{e}: {} / {}", output.stdout, output.stderr))
}

#[test]
fn the_container_has_no_network_privileges_or_host_environment() {
    if !docker_tests() {
        return;
    }
    let label = label("posture");
    let sandbox = sandbox(&label, Duration::from_secs(60));
    let out = OutputDir::new(&[]).unwrap();
    let output = node(
        &sandbox,
        r"
import net from 'node:net';
import dns from 'node:dns';
import os from 'node:os';
import fs from 'node:fs';
const tcp = await new Promise((resolve) => {
  const socket = net.connect({ host: '1.1.1.1', port: 443, timeout: 3000 });
  socket.on('connect', () => { socket.destroy(); resolve('connected'); });
  socket.on('error', (e) => resolve(e.code));
  socket.on('timeout', () => { socket.destroy(); resolve('timeout'); });
});
const lookup = await dns.promises.lookup('example.com').then(() => 'resolved', (e) => e.code);
const status = fs.readFileSync('/proc/self/status', 'utf8');
const field = (name) => status.split('\n').find((l) => l.startsWith(name + ':')).split(':')[1].trim();
console.log(JSON.stringify({
  tcp, lookup,
  interfaces: Object.keys(os.networkInterfaces()),
  uid: process.getuid(), env: Object.keys(process.env).sort(),
  capEff: field('CapEff'), capBnd: field('CapBnd'), noNewPrivs: field('NoNewPrivs'), seccomp: field('Seccomp'),
}));
",
        &out,
    );
    assert!(output.succeeded(), "{output:?}");
    let posture = json(&output);
    assert_ne!(posture["tcp"], "connected", "{posture}");
    assert_ne!(posture["lookup"], "resolved", "{posture}");
    assert_eq!(
        posture["interfaces"],
        serde_json::json!(["lo"]),
        "{posture}"
    );
    assert_ne!(posture["uid"], 0);
    assert_eq!(posture["capEff"], "0000000000000000");
    assert_eq!(posture["capBnd"], "0000000000000000");
    assert_eq!(posture["noNewPrivs"], "1");
    assert_eq!(posture["seccomp"], "2", "seccomp filter mode");
    // Only the image's own environment (and Docker's HOSTNAME): nothing from the worker.
    let env: BTreeSet<String> = posture["env"]
        .as_array()
        .unwrap()
        .iter()
        .map(|v| v.as_str().unwrap().to_owned())
        .collect();
    let allowed: BTreeSet<String> = [
        "ADAPTIVE_GUEST_BINARYEN_DIR",
        "ADAPTIVE_GUEST_EXTISM_JS_DIR",
        "HOME",
        "HOSTNAME",
        "PATH",
        // From the distroless base image.
        "SSL_CERT_FILE",
        "TMPDIR",
    ]
    .iter()
    .map(|s| (*s).to_owned())
    .collect();
    assert!(env.is_subset(&allowed), "unexpected environment: {env:?}");
    assert!(containers(&label).is_empty());
}

#[test]
fn writes_outside_out_fail() {
    if !docker_tests() {
        return;
    }
    let label = label("writes");
    let sandbox = sandbox(&label, Duration::from_secs(60));
    let out = OutputDir::new(&[]).unwrap();
    let output = node(
        &sandbox,
        r"
import fs from 'node:fs';
const result = {};
for (const target of ['/x', '/etc/passwd', '/src/x', '/opt/adaptive/x', '/usr/bin/x', '/proc/sys/kernel/x', '/sys/x']) {
  try { fs.writeFileSync(target, 'x'); result[target] = 'written'; } catch (e) { result[target] = e.code; }
}
// /tmp is a size-limited tmpfs: fill it with files under the per-file limit.
const chunk = Buffer.alloc(32 << 20);
result.tmp = 'written';
try { for (let i = 0; i < 16; i++) fs.writeFileSync(`/tmp/fill-${i}`, chunk); } catch (e) { result.tmp = e.code; }
fs.writeFileSync('/out/ok.wasm', 'ok');
console.log(JSON.stringify(result));
",
        &out,
    );
    assert!(output.succeeded(), "{output:?}");
    let result = json(&output);
    for (target, outcome) in result.as_object().unwrap() {
        assert_ne!(outcome, "written", "{target} was writable: {result}");
    }
    assert_eq!(result["tmp"], "ENOSPC", "{result}");
    let collected =
        collect_output(out.path(), &set(&["ok.wasm"]), OutputLimits::default()).unwrap();
    assert_eq!(collected["ok.wasm"], b"ok");
    assert!(containers(&label).is_empty());
}

fn set(paths: &[&str]) -> BTreeSet<String> {
    paths.iter().map(|p| (*p).to_owned()).collect()
}

#[test]
fn hostile_output_is_refused() {
    if !docker_tests() {
        return;
    }
    let label = label("output");
    let sandbox = sandbox(&label, Duration::from_secs(60));
    let limits = OutputLimits::default();

    // Symlinks (also to host paths) and hard links.
    let out = OutputDir::new(&[]).unwrap();
    let output = node(
        &sandbox,
        r"
import fs from 'node:fs';
fs.symlinkSync('/etc/passwd', '/out/a.wasm');
fs.writeFileSync('/out/b.wasm', 'b');
fs.linkSync('/out/b.wasm', '/out/c.wasm');
fs.mkdirSync('/out/d');
fs.symlinkSync('/', '/out/d/root');
",
        &out,
    );
    assert!(output.succeeded(), "{output:?}");
    let errors =
        collect_output(out.path(), &set(&["a.wasm", "b.wasm", "c.wasm"]), limits).unwrap_err();
    let found: BTreeSet<&str> = errors.iter().map(|d| d.code.as_str()).collect();
    assert!(
        found.contains("output.symlink") && found.contains("output.hardlink"),
        "{errors:#?}"
    );

    // More files than allowed.
    let out = OutputDir::new(&[]).unwrap();
    let output = node(
        &sandbox,
        "import fs from 'node:fs'; for (let i = 0; i < 5000; i++) fs.writeFileSync(`/out/f${i}`, '');",
        &out,
    );
    assert!(output.succeeded(), "{output:?}");
    let errors = collect_output(out.path(), &set(&["f0"]), limits).unwrap_err();
    assert!(
        errors.iter().any(|d| d.code == "output.too_many_files"),
        "{errors:#?}"
    );

    // A file over the output cap (but under the per-file write limit).
    let out = OutputDir::new(&[]).unwrap();
    let output = node(
        &sandbox,
        "import fs from 'node:fs'; fs.writeFileSync('/out/big.wasm', Buffer.alloc(40 << 20));",
        &out,
    );
    assert!(output.succeeded(), "{output:?}");
    let errors = collect_output(out.path(), &set(&["big.wasm"]), limits).unwrap_err();
    assert!(
        errors.iter().any(|d| d.code == "output.too_large"),
        "{errors:#?}"
    );

    // A file over the per-file write limit: the writer is stopped (SIGXFSZ/EFBIG) at 64 MiB.
    let out = OutputDir::new(&[]).unwrap();
    let output = node(
        &sandbox,
        "import fs from 'node:fs'; fs.writeFileSync('/out/huge.wasm', Buffer.alloc(100 << 20));",
        &out,
    );
    assert!(!output.succeeded(), "{output:?}");
    let size = std::fs::metadata(out.path().join("huge.wasm")).map_or(0, |m| m.len());
    assert!(size <= 64 << 20, "{size}");
    assert!(containers(&label).is_empty());
}

#[test]
fn process_floods_are_contained() {
    if !docker_tests() {
        return;
    }
    let label = label("pids");
    let sandbox = sandbox(&label, Duration::from_secs(30));
    let out = OutputDir::new(&[]).unwrap();
    // Count how many blocking children the container may hold.
    let output = node(
        &sandbox,
        r"
import { spawn } from 'node:child_process';
let spawned = 0;
let error = null;
const children = [];
for (let i = 0; i < 1000 && error === null; i++) {
  const child = spawn('/usr/bin/sh', ['-c', 'read line'], { stdio: ['pipe', 'ignore', 'ignore'] });
  await new Promise((resolve) => {
    child.once('spawn', () => { spawned++; children.push(child); resolve(); });
    child.once('error', (e) => { error = e.code; resolve(); });
  });
}
for (const child of children) child.kill('SIGKILL');
console.log(JSON.stringify({ spawned, error }));
",
        &out,
    );
    assert!(output.succeeded(), "{output:?}");
    let result = json(&output);
    let spawned = result["spawned"].as_u64().unwrap();
    assert!(spawned < 256, "{result}");
    assert_eq!(result["error"], "EAGAIN", "{result}");

    // The classic shell fork bomb ends (pids limit, then the wall clock) and is cleaned up.
    let started = Instant::now();
    let output = sandbox
        .run(&RunSpec {
            entrypoint: Some("/usr/bin/sh"),
            args: &["-c", "bomb() { bomb | bomb & }; bomb; sleep_forever() { while :; do :; done; }; sleep_forever"],
            ..RunSpec::default()
        })
        .unwrap();
    assert_eq!(output.exit, Exit::TimedOut, "{output:?}");
    assert!(started.elapsed() < Duration::from_secs(90));
    assert!(
        containers(&label).is_empty(),
        "the fork bomb's container was left behind"
    );
}

#[test]
fn cancellation_kills_the_container() {
    if !docker_tests() {
        return;
    }
    let label = label("cancel");
    let sandbox = sandbox(&label, Duration::from_secs(120));
    let cancel = std::sync::atomic::AtomicBool::new(false);
    let started = Instant::now();
    let output = std::thread::scope(|scope| {
        scope.spawn(|| {
            std::thread::sleep(Duration::from_secs(2));
            cancel.store(true, std::sync::atomic::Ordering::SeqCst);
        });
        sandbox
            .run(&RunSpec {
                args: &["-e", "for (;;) {}"],
                cancel: Some(&cancel),
                ..RunSpec::default()
            })
            .unwrap()
    });
    assert_eq!(output.exit, Exit::Cancelled);
    assert!(started.elapsed() < Duration::from_secs(60));
    assert!(containers(&label).is_empty());
}
