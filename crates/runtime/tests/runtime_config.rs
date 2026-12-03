//! Local installation loading (`adaptive.local.json`): every inconsistency refuses the whole
//! configuration, and the `adaptive-runtime serve` binary refuses to start on it.
#![allow(
    clippy::expect_used,
    clippy::panic,
    clippy::unwrap_used,
    reason = "integration tests; clippy.toml's allow-*-in-tests only covers #[test] fns"
)]

mod support;

use std::process::{Command, Stdio};
use std::sync::OnceLock;
use std::time::{Duration, Instant};

use adaptive_runtime::installations::Installations;
use adaptive_runtime::sandbox::{EngineConfig, SandboxEngine};
use serde_json::{Value, json};
use support::{BUNDLE, Fixture, keys_spec};

/// One engine per test process, so the reference guard compiles once.
fn engine() -> &'static SandboxEngine {
    static ENGINE: OnceLock<SandboxEngine> = OnceLock::new();
    ENGINE.get_or_init(|| SandboxEngine::new(EngineConfig::default()).expect("engine"))
}

const MANIFEST: &str = "features/installation-compliance/manifest.json";
const CONFIG: &str = "adaptive.local.json";

#[test]
fn the_fixture_loads() {
    let fixture = Fixture::new();
    let installations = Installations::load(&fixture.config_path(), engine()).unwrap();
    assert_eq!(installations.generation(), 7);
    assert_eq!(installations.installations("tenant-a").len(), 1);
    assert!(installations.installations("tenant-b").is_empty());
    assert_eq!(
        installations
            .guards("tenant-a", "job.beforeComplete", "1.0.0")
            .len(),
        1
    );
    // A contract version outside the manifest's range selects no guard.
    assert!(
        installations
            .guards("tenant-a", "job.beforeComplete", "2.0.0")
            .is_empty()
    );
}

#[test]
fn inconsistent_configurations_are_refused() {
    type Edit = Box<dyn Fn(&Fixture)>;
    let json_edit = |path: &'static str, edit: fn(&mut Value)| -> Edit {
        Box::new(move |fixture: &Fixture| fixture.edit_json(path, edit))
    };
    let cases: Vec<(&str, Edit, &str)> = vec![
        (
            "ui digest mismatch",
            Box::new(|f: &Fixture| {
                f.edit_json(&format!("{BUNDLE}/ui/inspection-panel.json"), |t| {
                    t["root"]["children"][0]["value"] = json!("Tampered");
                });
            }),
            "does not match its manifest digest",
        ),
        (
            "wasm digest mismatch",
            Box::new(|f: &Fixture| {
                let mut wasm = support::reference_guard();
                wasm.push(0);
                f.write(&format!("{BUNDLE}/hooks/before-complete.wasm"), &wasm);
            }),
            "does not match its manifest digest",
        ),
        (
            "grant not requested by the manifest",
            json_edit(CONFIG, |c| {
                c["installations"][0]["grants"] = json!(["jobs.read", "inspections.write"])
            }),
            "is not requested by the `installation-compliance` manifest",
        ),
        (
            "grant not declared by the contract",
            Box::new(|f: &Fixture| {
                f.edit_json(MANIFEST, |m| {
                    m["permissions"] = json!(["jobs.read", "jobs.delete"])
                });
                f.edit_json(CONFIG, |c| {
                    c["installations"][0]["grants"] = json!(["jobs.delete"])
                });
            }),
            "`jobs.delete` is not declared by the contract",
        ),
        (
            "duplicate grant",
            json_edit(CONFIG, |c| {
                c["installations"][0]["grants"] = json!(["jobs.read", "jobs.read"])
            }),
            "/installations/0/grants: [\"jobs.read\",\"jobs.read\"] has non-unique elements",
        ),
        (
            "duplicate installation",
            json_edit(CONFIG, |c| {
                let first = c["installations"][0].clone();
                c["installations"].as_array_mut().unwrap().push(first);
            }),
            "semantic: installations[2]: duplicate installation tenant-a installation-compliance",
        ),
        (
            "installation of an unconfigured feature",
            json_edit(CONFIG, |c| {
                c["installations"][0]["feature"] = json!("other-feature")
            }),
            "semantic: installations[0].feature `other-feature` is not in features",
        ),
        (
            "contract path escapes with ..",
            json_edit(CONFIG, |c| c["contract"] = json!("../contract.json")),
            "schema: /contract: \"../contract.json\" does not match",
        ),
        (
            "absolute bundle path",
            json_edit(CONFIG, |c| {
                c["features"]["installation-compliance"]["bundle"] = json!("/etc")
            }),
            "schema: /features/installation-compliance/bundle: \"/etc\" does not match",
        ),
        (
            "bundle symlink escapes the config directory",
            Box::new(|f: &Fixture| {
                let outside = tempfile::tempdir().unwrap().keep();
                std::fs::rename(f.root().join(BUNDLE), outside.join("bundle")).unwrap();
                std::os::unix::fs::symlink(outside.join("bundle"), f.root().join(BUNDLE)).unwrap();
            }),
            "resolves outside its directory",
        ),
        (
            "contract for another app",
            json_edit("contract.json", |c| c["appId"] = json!("app_other")),
            "is for app `app_other`",
        ),
        (
            "contract schema with a remote $ref",
            json_edit("contract.json", |c| {
                c["schemas"]["JobRef"]["properties"]["jobId"] =
                    json!({ "$ref": "https://example.com/x.json" });
            }),
            "does not compile",
        ),
        (
            "manifest id differs from its key",
            json_edit(MANIFEST, |m| m["id"] = json!("other-feature")),
            "manifest id is `other-feature`",
        ),
        (
            "hook range not admitted by the contract",
            json_edit(MANIFEST, |m| {
                m["requires"]["hooks"]["job.beforeComplete"] = json!("^2.0.0")
            }),
            "does not admit the contract's 1.0.0",
        ),
        (
            "required resource missing from the contract",
            json_edit(MANIFEST, |m| {
                m["requires"]["resources"]["jobs.delete"] = json!("^1.0.0")
            }),
            "requires.resources.jobs.delete: not in the contract",
        ),
        (
            "ui data resource not in requires.resources",
            Box::new(|f: &Fixture| {
                f.edit_json(MANIFEST, |m| m["requires"]["resources"] = json!({}));
                f.refresh_digests();
            }),
            "which is not in requires.resources",
        ),
        (
            "ui tree outside the ui-tree schema",
            Box::new(|f: &Fixture| {
                f.edit_json(&format!("{BUNDLE}/ui/inspection-panel.json"), |t| {
                    t["root"] = json!({ "type": "iframe", "src": "https://example.com" });
                });
                f.refresh_digests();
            }),
            "ui `job.details.sidebar`: schema: /root:",
        ),
        (
            "guard module rejected by the sandbox",
            Box::new(|f: &Fixture| {
                f.write(
                    &format!("{BUNDLE}/hooks/before-complete.wasm"),
                    b"\0asm\x01\0\0\0garbage",
                );
                f.refresh_digests();
            }),
            "module rejected",
        ),
        (
            "manifest file missing",
            Box::new(|f: &Fixture| std::fs::remove_file(f.root().join(MANIFEST)).unwrap()),
            "manifest.json",
        ),
        (
            "hidden path segment",
            json_edit(CONFIG, |c| c["contract"] = json!(".contract.json")),
            "schema: /contract: \".contract.json\" does not match",
        ),
        (
            "panel file name is not kebab-case",
            Box::new(|f: &Fixture| {
                let ui = f.root().join(BUNDLE).join("ui");
                std::fs::rename(
                    ui.join("inspection-panel.json"),
                    ui.join("Inspection_Panel.json"),
                )
                .unwrap();
                f.edit_json(MANIFEST, |m| {
                    m["ui"]["job.details.sidebar"]["path"] = json!("ui/Inspection_Panel.json");
                });
                f.refresh_digests();
            }),
            "cannot be served: schema: /panels/0/panelId: \"Inspection_Panel\" does not match",
        ),
        (
            "unknown config member",
            json_edit(CONFIG, |c| c["extra"] = json!(true)),
            "schema: : Additional properties are not allowed ('extra' was unexpected)",
        ),
        (
            "generation above 2^53 - 1",
            json_edit(CONFIG, |c| {
                c["generation"] = json!(9_007_199_254_740_992_u64)
            }),
            "schema: /generation:",
        ),
        (
            "config for another protocol",
            json_edit(CONFIG, |c| c["protocol"] = json!(2)),
            "schema: /protocol: 1 was expected",
        ),
    ];
    let mut failures = Vec::new();
    for (label, edit, expected) in cases {
        let fixture = Fixture::new();
        edit(&fixture);
        match Installations::load(&fixture.config_path(), engine()) {
            Ok(_) => failures.push(format!("{label}: accepted")),
            Err(error) if error.to_string().contains(expected) => {}
            Err(error) => failures.push(format!("{label}: expected `{expected}`, got `{error}`")),
        }
    }
    assert!(failures.is_empty(), "{failures:#?}");
}

#[test]
fn json_files_may_be_pinned_by_their_canonical_digest() {
    let fixture = Fixture::new();
    let tree = fixture.json(&format!("{BUNDLE}/ui/inspection-panel.json"));
    let canonical = adaptive_protocol::digest_json(&tree).unwrap();
    fixture.edit_json(MANIFEST, |m| {
        m["ui"]["job.details.sidebar"]["digest"] = json!(canonical.as_str());
    });
    Installations::load(&fixture.config_path(), engine()).unwrap();
}

#[test]
fn the_container_example_config_loads() {
    let config = support::repo_root().join("infra/runtime/example/adaptive.local.json");
    let installations = Installations::load(&config, engine()).unwrap();
    assert_eq!(installations.installations("tenant-a").len(), 1);
}

fn runtime_binary() -> Command {
    Command::new(env!("CARGO_BIN_EXE_adaptive-runtime"))
}

#[test]
fn the_binary_refuses_to_start_on_an_invalid_config_without_leaking_keys() {
    let fixture = Fixture::new();
    fixture.edit_json(CONFIG, |c| {
        c["installations"][0]["grants"] = json!(["inspections.write"])
    });
    let output = runtime_binary()
        .args(["serve", "--listen", "127.0.0.1:0", "--config"])
        .arg(fixture.config_path())
        .env("ADAPTIVE_RUNTIME_KEYS", keys_spec())
        .output()
        .unwrap();
    assert!(!output.status.success());
    let stderr = String::from_utf8_lossy(&output.stderr);
    assert!(stderr.contains("refusing to start"), "{stderr}");
    assert!(stderr.contains("inspections.write"), "{stderr}");
    assert!(
        !stderr.contains(&"42".repeat(32)),
        "secret in logs: {stderr}"
    );

    // Missing or weak keys also refuse to start, without echoing the value.
    let weak = format!("k:{}", "ab".repeat(16 - 1));
    let output = runtime_binary()
        .args(["serve", "--listen", "127.0.0.1:0", "--config"])
        .arg(Fixture::new().config_path())
        .env("ADAPTIVE_RUNTIME_KEYS", &weak)
        .output()
        .unwrap();
    assert!(!output.status.success());
    let stderr = String::from_utf8_lossy(&output.stderr);
    assert!(stderr.contains("invalid signing keys"), "{stderr}");
    assert!(!stderr.contains(&"ab".repeat(15)), "{stderr}");
}

#[test]
fn the_binary_serves_passes_its_healthcheck_and_stops_on_sigterm() {
    let fixture = Fixture::new();
    let port = std::net::TcpListener::bind("127.0.0.1:0")
        .unwrap()
        .local_addr()
        .unwrap()
        .port();
    let listen = format!("127.0.0.1:{port}");
    let mut child = runtime_binary()
        .args(["serve", "--listen", &listen])
        .env("ADAPTIVE_LOCAL_CONFIG", fixture.config_path())
        .env("ADAPTIVE_RUNTIME_KEYS", keys_spec())
        .env("ADAPTIVE_RUNTIME_LOG_FORMAT", "json")
        .stdout(Stdio::null())
        .stderr(Stdio::piped())
        .spawn()
        .unwrap();
    let healthy = |listen: &str| {
        runtime_binary()
            .args(["healthcheck", "--listen", listen])
            .stderr(Stdio::null())
            .status()
            .unwrap()
            .success()
    };
    let started = Instant::now();
    while !healthy(&listen) {
        assert!(
            started.elapsed() < Duration::from_secs(60),
            "runtime did not become healthy"
        );
        assert!(child.try_wait().unwrap().is_none(), "runtime exited early");
        std::thread::sleep(Duration::from_millis(100));
    }
    let status = Command::new("kill")
        .args(["-TERM", &child.id().to_string()])
        .status()
        .unwrap();
    assert!(status.success());
    let output = child.wait_with_output().unwrap();
    assert!(output.status.success(), "exit {:?}", output.status);
    let logs = String::from_utf8_lossy(&output.stderr);
    assert!(logs.contains("installations loaded"), "{logs}");
    assert!(logs.contains("shutdown complete"), "{logs}");
    assert!(!logs.contains(&"42".repeat(32)), "secret in logs");
    // Not healthy once stopped.
    assert!(!healthy(&listen));
}
