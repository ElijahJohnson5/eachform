//! Digest pins in the local config (`contractDigest`, `manifestDigest`): a pinned contract or
//! manifest whose canonical digest differs is refused at start and on reload, an absent pin
//! changes nothing, and reformatting a pinned file keeps its pin valid.
#![allow(
    clippy::expect_used,
    clippy::panic,
    clippy::unwrap_used,
    reason = "integration tests; clippy.toml's allow-*-in-tests only covers #[test] fns"
)]

mod support;

use std::sync::OnceLock;

use adaptive_protocol::digest_json;
use adaptive_runtime::installations::Installations;
use adaptive_runtime::sandbox::{EngineConfig, SandboxEngine};
use serde_json::{Value, json};
use support::{BUNDLE, Fixture, Server};

const CONFIG: &str = "adaptive.local.json";
const CONTRACT: &str = "contract.json";
const FEATURE: &str = "installation-compliance";

fn engine() -> &'static SandboxEngine {
    static ENGINE: OnceLock<SandboxEngine> = OnceLock::new();
    ENGINE.get_or_init(|| SandboxEngine::new(EngineConfig::default()).expect("engine"))
}

fn manifest_path() -> String {
    format!("{BUNDLE}/manifest.json")
}

/// The canonical (RFC 8785) digest of a JSON file in the fixture.
fn digest(fixture: &Fixture, path: &str) -> String {
    digest_json(&fixture.json(path))
        .unwrap()
        .as_str()
        .to_owned()
}

/// Pins the contract and the manifest at their current canonical digests.
fn pin(fixture: &Fixture) {
    let contract = digest(fixture, CONTRACT);
    let manifest = digest(fixture, &manifest_path());
    fixture.edit_json(CONFIG, |config| {
        config["contractDigest"] = json!(contract);
        config["features"][FEATURE]["manifestDigest"] = json!(manifest);
    });
}

fn load(fixture: &Fixture) -> Result<Installations, String> {
    Installations::load(&fixture.config_path(), engine()).map_err(|e| e.to_string())
}

#[test]
fn absent_pins_change_nothing() {
    let fixture = Fixture::phase2();
    let config = fixture.json(CONFIG);
    assert!(config.get("contractDigest").is_none());
    assert!(config["features"][FEATURE].get("manifestDigest").is_none());
    load(&fixture).unwrap();
}

#[test]
fn matching_pins_load() {
    let fixture = Fixture::phase2();
    pin(&fixture);
    load(&fixture).unwrap();
}

#[test]
fn reformatted_pinned_files_still_match() {
    let fixture = Fixture::phase2();
    pin(&fixture);
    for path in [CONTRACT.to_owned(), manifest_path()] {
        let before = std::fs::read(fixture.root().join(&path)).unwrap();
        // Compact instead of pretty, with a trailing newline: other bytes, same document.
        let mut compact = serde_json::to_vec(&fixture.json(&path)).unwrap();
        compact.push(b'\n');
        assert_ne!(before, compact);
        fixture.write(&path, &compact);
    }
    load(&fixture).unwrap();
}

#[test]
fn a_changed_pinned_contract_is_refused() {
    let fixture = Fixture::phase2();
    pin(&fixture);
    fixture.edit_json(CONTRACT, |contract| {
        contract["permissions"]["inspections.write"]["description"] = json!("Anything.");
    });
    let error = load(&fixture).unwrap_err();
    assert!(
        error.contains("contract `contract.json`: does not match the config's contractDigest"),
        "{error}"
    );
}

#[test]
fn a_changed_pinned_manifest_is_refused() {
    let fixture = Fixture::phase2();
    pin(&fixture);
    // Whoever writes the bundle swaps a UI file and re-pins its digest in the manifest: the
    // bundle is self-consistent, but the manifest is no longer the approved one.
    fixture.edit_json(&format!("{BUNDLE}/ui/inspection-panel.json"), |tree| {
        tree["root"]["children"][0]["value"] = json!("Swapped");
    });
    fixture.refresh_digests();
    let error = load(&fixture).unwrap_err();
    assert!(
        error.contains(
            "feature `installation-compliance`: manifest.json: does not match the config's manifestDigest"
        ),
        "{error}"
    );
}

#[test]
fn a_pin_that_is_not_a_digest_is_refused() {
    let fixture = Fixture::phase2();
    fixture.edit_json(CONFIG, |config| {
        config["contractDigest"] = json!("sha256:abc")
    });
    let error = load(&fixture).unwrap_err();
    assert!(error.contains("schema"), "{error}");
}

#[tokio::test]
async fn a_reload_onto_a_mismatched_pin_fails_closed() {
    let fixture = Fixture::phase2();
    pin(&fixture);
    let server = Server::start(fixture).await;
    let request = support::slot_request("tenant-a", &json!({ "jobId": "job_123" }));
    let body: Value = server.post_ok("/v1/resolve-slot", &request).await;
    assert_eq!(body["panels"].as_array().unwrap().len(), 1);

    server.fixture.edit_json(CONTRACT, |contract| {
        contract["permissions"]["inspections.write"]["description"] = json!("Anything.");
    });
    server
        .fixture
        .edit_json(CONFIG, |config| config["generation"] = json!(8));
    let error = server.reload().await.unwrap_err();
    assert!(error.contains("contractDigest"), "{error}");
    // Like any failed reload: the installation state is unknown for every tenant (never
    // "nothing installed", never the unpinned contract).
    let (_, reply) = server.post_signed("/v1/resolve-slot", &request).await;
    assert_eq!(reply.status, 503);
    assert_eq!(reply.json()["error"], "installation_state_unknown");
    server.stop().await;
}
