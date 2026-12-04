//! Managed mode: snapshot acceptance (ADR-0008 rules 1–4). A fake control plane serves snapshots
//! signed with real SLH-DSA keys; each test drives `sync_once` and checks what the runtime
//! serves and reports. See `managed_support` for the fixtures.
#![allow(
    clippy::expect_used,
    clippy::panic,
    clippy::unwrap_used,
    reason = "integration tests"
)]

mod managed_support;
mod support;

use eachform_protocol::signature::{FileSigner, Purpose, SignedEnvelope};
use eachform_protocol::{InstallationIndex, decode};
use eachform_runtime::managed::SyncOutcome;
use managed_support::{
    APP, ControlPlane, ENV_ID, Install, Keys, LEASE, Managed, OTHER_ENV_ID, SnapshotSpec, World,
    allowed_input, certified, sign_artifact, sync_response,
};
use serde_json::{Value, json};
use support::denied_input;

/// The refusal code of `outcome`.
fn refused(outcome: &SyncOutcome) -> &'static str {
    match outcome {
        SyncOutcome::Refused(refusal) => refusal.code,
        other => panic!("expected a refusal, got {other:?}"),
    }
}

/// The runtime serves generation `generation` with the guarded artifact: tenant A's denied input
/// is denied by the guard.
async fn assert_serves_guarded(runtime: &Managed, generation: u64) {
    let outcome = runtime.guard("tenant-a", &denied_input()).await;
    assert_eq!(outcome["outcome"], "denied", "{outcome}");
    assert_eq!(outcome["generation"], generation);
    let slot = runtime.slot("tenant-a").await;
    assert_eq!(slot["generation"], generation);
    assert_eq!(slot["panels"][0]["panelId"], "inspection-panel", "{slot}");
}

/// A cold runtime that refused everything stays unknown and fails closed.
async fn assert_unknown(runtime: &Managed) {
    let outcome = runtime.guard("tenant-b", &allowed_input()).await;
    assert_eq!(outcome["outcome"], "unavailable", "{outcome}");
    assert_eq!(outcome["unavailable"]["kind"], "state_unknown");
    let slot = runtime.slot("tenant-a").await;
    assert_eq!(slot["panels"], json!([]));
    assert_eq!(runtime.health().await["installationState"], "unknown");
}

#[tokio::test(flavor = "multi_thread")]
async fn a_signed_snapshot_activates_and_is_acknowledged() {
    let world = World::new().await;
    world.publish(1, &world.guarded);
    let runtime = world.runtime().await;
    assert_unknown(&runtime).await;

    assert_eq!(runtime.syncer.sync_once().await, SyncOutcome::Activated(1));
    assert_serves_guarded(&runtime, 1).await;
    // Tenant B has nothing installed, and that state is known: allowed.
    let outcome = runtime.guard("tenant-b", &denied_input()).await;
    assert_eq!(outcome["outcome"], "allowed");
    let health = runtime.health().await;
    assert_eq!(health["installationState"], "known");
    assert_eq!(health["mode"], "managed");
    assert_eq!(health["state"], "active");
    assert_eq!(health["generation"], 1);
    assert!(health["notAfter"].is_string());

    // Unchanged: 304 with the active snapshot's ETag.
    assert_eq!(runtime.syncer.sync_once().await, SyncOutcome::NotModified);
    let requests = world.plane.requests();
    let latest: Vec<_> = requests
        .iter()
        .filter(|(_, path, _)| path.ends_with("/snapshots/latest"))
        .collect();
    let if_none_match = latest
        .last()
        .unwrap()
        .2
        .iter()
        .find(|(name, _)| name == "if-none-match");
    assert!(if_none_match.is_some_and(|(_, value)| value.starts_with("\"sha256:")));
    // Every request is authenticated and traced.
    for (_, _, headers) in &requests {
        assert!(headers.iter().any(|(n, _)| n == "authorization"));
        assert!(
            headers
                .iter()
                .any(|(n, v)| n == "x-trace-id" && v.len() == 32)
        );
    }

    let ack = runtime.syncer.ack().await.unwrap();
    let sent = world.plane.acks().pop().unwrap();
    assert_eq!(sent, serde_json::to_value(&ack).unwrap());
    let snapshot_digest = runtime
        .runtime
        .active()
        .unwrap()
        .lease()
        .unwrap()
        .snapshot_digest
        .clone();
    assert_eq!(sent["state"], "active");
    assert_eq!(sent["activeGeneration"], 1);
    assert_eq!(sent["activeSnapshot"], snapshot_digest);
    assert_eq!(sent["instanceId"], runtime.syncer.instance_id());
    assert_eq!(sent["runtimeVersion"], env!("CARGO_PKG_VERSION"));
    assert!(sent.get("lastError").is_none());
    assert!(sent.get("previousGeneration").is_none());
    // The ack is a valid protocol document.
    decode::<eachform_protocol::RuntimeAck>(&serde_json::to_vec(&sent).unwrap()).unwrap();
    runtime.stop().await;
}

#[tokio::test(flavor = "multi_thread")]
async fn the_installation_index_is_served_signed_and_bound_to_the_active_snapshot() {
    let world = World::new().await;
    world.publish(1, &world.guarded);
    let runtime = world.runtime().await;
    let reply = runtime.signed("GET", "/v1/installation-index", b"").await;
    assert_eq!(reply.status, 404, "none before a snapshot activates");
    assert_eq!(reply.json(), json!({ "error": "not_found" }));

    runtime.syncer.sync_once().await;
    let reply = runtime.signed("GET", "/v1/installation-index", b"").await;
    assert_eq!(reply.status, 200);
    let verified = eachform_protocol::signature::verify_envelope::<InstallationIndex>(
        &reply.body,
        &world.keys.trust,
        world.now,
    )
    .unwrap();
    assert_eq!(verified.payload.generation, 1);
    assert_eq!(verified.payload.environment.id, ENV_ID);
    assert!(verified.payload.has_guard("tenant-a", "job.beforeComplete"));
    assert!(!verified.payload.has_guard("tenant-b", "job.beforeComplete"));
    let active = runtime.runtime.active().unwrap();
    assert_eq!(
        verified.payload.snapshot,
        active.lease().unwrap().snapshot_digest
    );

    // Unsigned requests never reach it.
    let reply = support::send(runtime.addr, "GET", "/v1/installation-index", &[], b"").await;
    assert_eq!(reply.status, 401);
    runtime.stop().await;
}

#[tokio::test(flavor = "multi_thread")]
async fn an_invalid_signature_is_refused() {
    let world = World::new().await;
    let bytes = world.spec(1, &world.guarded).sign(&world.keys);
    let mut response: Value = serde_json::from_slice(&bytes).unwrap();
    // Flip one character of the snapshot signature.
    let signature = response["snapshot"]["signature"]["value"]
        .as_str()
        .unwrap()
        .to_owned();
    let flipped = if signature.starts_with('A') { "B" } else { "A" };
    response["snapshot"]["signature"]["value"] = json!(format!("{flipped}{}", &signature[1..]));
    world
        .plane
        .set_latest(serde_json::to_vec(&response).unwrap());
    let runtime = world.runtime().await;
    assert_eq!(
        refused(&runtime.syncer.sync_once().await),
        "signature_invalid"
    );
    assert_unknown(&runtime).await;

    let ack = runtime.syncer.ack().await.unwrap();
    assert_eq!(serde_json::to_value(ack.state).unwrap(), json!("error"));
    let error = ack.last_error.unwrap();
    assert_eq!(error.code, "signature_invalid");
    assert!(ack.active_generation.is_none());
    runtime.stop().await;
}

#[tokio::test(flavor = "multi_thread")]
async fn an_untrusted_root_is_refused() {
    let world = World::new().await;
    // Signed under a root this runtime does not trust.
    let stranger = Keys::with_root("stranger-root");
    world
        .plane
        .set_latest(world.spec(1, &world.guarded).sign(&stranger));
    let runtime = world.runtime().await;
    assert_eq!(refused(&runtime.syncer.sync_once().await), "unknown_root");
    assert_unknown(&runtime).await;
    // A forged root that reuses the trusted root's key id.
    let forged = Keys::new();
    world
        .plane
        .set_latest(world.spec(1, &world.guarded).sign(&forged));
    assert_eq!(
        refused(&runtime.syncer.sync_once().await),
        "certificate_signature_invalid"
    );
    assert_unknown(&runtime).await;
    runtime.stop().await;
}

#[tokio::test(flavor = "multi_thread")]
async fn expired_and_not_yet_valid_certificates_are_refused() {
    let world = World::new().await;
    let now = world.now;
    let purposes = [Purpose::Artifact, Purpose::Snapshot, Purpose::Index];
    for (not_before, not_after, code) in [
        (now - 7200, now - 3600, "certificate_expired"),
        (now + 3600, now + 7200, "certificate_not_yet_valid"),
    ] {
        let online = certified(
            &world.keys.root,
            FileSigner::generate("test-online").unwrap(),
            not_before,
            not_after,
            &purposes,
        );
        let unused = FileSigner::generate("unused").unwrap();
        let keys = Keys {
            online_key: unused.key_file(),
            root: unused,
            online,
            trust: world.keys.trust.clone(),
        };
        world
            .plane
            .set_latest(world.spec(1, &world.guarded).sign(&keys));
        let runtime = world.runtime().await;
        assert_eq!(refused(&runtime.syncer.sync_once().await), code);
        runtime.stop().await;
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn a_certificate_without_the_snapshot_purpose_is_refused() {
    let world = World::new().await;
    let bytes = world.spec(1, &world.guarded).sign(&world.keys);
    let mut response: Value = serde_json::from_slice(&bytes).unwrap();
    // The same online key, certified by the trusted root for artifacts only: signing refuses
    // such a certificate, so swap it into the signed envelope.
    let online = FileSigner::from_key_file(&world.keys.online_key).unwrap();
    let narrow = certified(
        &world.keys.root,
        online,
        world.now - 3600,
        world.now + 86_400,
        &[Purpose::Artifact],
    );
    response["snapshot"]["certificate"] = serde_json::to_value(narrow.certificate()).unwrap();
    world
        .plane
        .set_latest(serde_json::to_vec(&response).unwrap());
    let runtime = world.runtime().await;
    assert_eq!(refused(&runtime.syncer.sync_once().await), "wrong_purpose");
    runtime.stop().await;
}

#[tokio::test(flavor = "multi_thread")]
async fn a_snapshot_for_another_environment_is_refused() {
    let world = World::new().await;
    let mut spec = world.spec(1, &world.guarded);
    spec.environment_id = OTHER_ENV_ID;
    world.plane.set_latest(spec.sign(&world.keys));
    let runtime = world.runtime().await;
    assert_eq!(
        refused(&runtime.syncer.sync_once().await),
        "wrong_environment"
    );
    assert_unknown(&runtime).await;
    runtime.stop().await;
}

#[tokio::test(flavor = "multi_thread")]
async fn a_lower_generation_is_a_replay_and_the_same_generation_must_be_identical() {
    let world = World::new().await;
    let generation_1 = world.publish(1, &world.guarded);
    let runtime = world.runtime().await;
    assert_eq!(runtime.syncer.sync_once().await, SyncOutcome::Activated(1));
    world.publish(2, &world.guarded);
    assert_eq!(runtime.syncer.sync_once().await, SyncOutcome::Activated(2));

    // Replay of generation 1 (validly signed, within its lease).
    world.plane.set_latest(generation_1);
    assert_eq!(refused(&runtime.syncer.sync_once().await), "replay");
    assert_serves_guarded(&runtime, 2).await;
    let ack = runtime.syncer.ack().await.unwrap();
    assert_eq!(ack.active_generation, Some(2));
    assert_eq!(ack.previous_generation, Some(1));
    let error = ack.last_error.unwrap();
    assert_eq!((error.code.as_str(), error.generation), ("replay", Some(1)));

    // Generation 2 re-signed (a new envelope, the same snapshot): a no-op.
    world.publish(2, &world.guarded);
    assert_eq!(runtime.syncer.sync_once().await, SyncOutcome::NoOp);

    // Generation 2 with different content: refused.
    let mut spec = world.spec(2, &world.unguarded);
    spec.installs.truncate(1);
    world.plane.set_latest(spec.sign(&world.keys));
    assert_eq!(
        refused(&runtime.syncer.sync_once().await),
        "generation_conflict"
    );
    assert_serves_guarded(&runtime, 2).await;
    runtime.stop().await;
}

#[tokio::test(flavor = "multi_thread")]
async fn an_expired_snapshot_is_never_activated() {
    let world = World::new().await;
    let mut spec = world.spec(1, &world.guarded);
    spec.issued_at = world.now - 2 * LEASE;
    world.plane.set_latest(spec.sign(&world.keys));
    let runtime = world.runtime().await;
    assert_eq!(
        refused(&runtime.syncer.sync_once().await),
        "snapshot_expired"
    );
    assert_unknown(&runtime).await;

    // Exactly at notAfter it is expired too (now >= notAfter).
    let mut spec = world.spec(1, &world.guarded);
    spec.issued_at = world.now - LEASE;
    world.plane.set_latest(spec.sign(&world.keys));
    assert_eq!(
        refused(&runtime.syncer.sync_once().await),
        "snapshot_expired"
    );
    runtime.stop().await;
}

#[tokio::test(flavor = "multi_thread")]
async fn an_artifact_whose_envelope_holds_another_digest_is_refused() {
    let world = World::new().await;
    world.publish(1, &world.guarded);
    // The control plane answers the guarded artifact's digest with the other artifact.
    world.plane.state.lock().unwrap().artifacts.insert(
        world.guarded.digest(),
        sign_artifact(&world.keys, &world.unguarded),
    );
    let runtime = world.runtime().await;
    assert_eq!(
        refused(&runtime.syncer.sync_once().await),
        "artifact_digest_mismatch"
    );
    assert_unknown(&runtime).await;
    runtime.stop().await;
}

#[tokio::test(flavor = "multi_thread")]
async fn an_artifact_for_another_app_is_refused() {
    let world = World::new().await;
    let mut other = world.guarded.clone();
    other.descriptor.app = "other-app".to_owned();
    world.plane.publish_artifact(&world.keys, &other);
    let spec = SnapshotSpec::new(
        1,
        world.now,
        &world.contract,
        vec![Install {
            tenant: "tenant-a",
            artifact: &other,
            grants: &["jobs.read"],
        }],
    );
    world.plane.set_latest(spec.sign(&world.keys));
    let runtime = world.runtime().await;
    assert_eq!(
        refused(&runtime.syncer.sync_once().await),
        "artifact_app_mismatch"
    );
    assert_eq!(APP, "fieldservice");
    runtime.stop().await;
}

#[tokio::test(flavor = "multi_thread")]
async fn blobs_must_match_their_digest_and_size() {
    let world = World::new().await;
    world.publish(1, &world.guarded);
    let runtime = world.runtime().await;
    assert_eq!(runtime.syncer.sync_once().await, SyncOutcome::Activated(1));

    // Generation 2's blob is served with other bytes: refused, generation 1 stays.
    world.publish(2, &world.unguarded);
    let panel = world.unguarded.blob_digest("ui/inspection-panel-v2.json");
    world
        .plane
        .state
        .lock()
        .unwrap()
        .blobs
        .insert(panel.clone(), b"{\"tampered\":true}".to_vec());
    assert_eq!(refused(&runtime.syncer.sync_once().await), "blob_mismatch");
    assert_serves_guarded(&runtime, 1).await;

    // The right bytes plus one: the size check refuses before anything is stored.
    let mut longer = world.unguarded.files["ui/inspection-panel-v2.json"].clone();
    longer.push(b' ');
    world
        .plane
        .state
        .lock()
        .unwrap()
        .blobs
        .insert(panel.clone(), longer);
    assert_eq!(
        refused(&runtime.syncer.sync_once().await),
        "download_failed"
    );
    assert_serves_guarded(&runtime, 1).await;

    // Fixed: generation 2 activates and the error clears.
    world.plane.publish_artifact(&world.keys, &world.unguarded);
    assert_eq!(runtime.syncer.sync_once().await, SyncOutcome::Activated(2));
    assert!(runtime.syncer.ack_body().last_error.is_none());
    runtime.stop().await;
}

#[tokio::test(flavor = "multi_thread")]
async fn a_download_cut_short_keeps_the_last_known_good_generation() {
    let world = World::new().await;
    world.publish(1, &world.guarded);
    let runtime = world.runtime().await;
    assert_eq!(runtime.syncer.sync_once().await, SyncOutcome::Activated(1));

    world.publish(2, &world.unguarded);
    let panel = world.unguarded.blob_digest("ui/inspection-panel-v2.json");
    world
        .plane
        .state
        .lock()
        .unwrap()
        .truncate
        .insert(panel.clone());
    let outcome = runtime.syncer.sync_once().await;
    assert_eq!(refused(&outcome), "download_failed");
    let SyncOutcome::Refused(refusal) = outcome else {
        unreachable!()
    };
    assert_eq!(refusal.generation, Some(2));
    assert_serves_guarded(&runtime, 1).await;
    let ack = runtime.syncer.ack().await.unwrap();
    assert_eq!(ack.active_generation, Some(1));
    assert_eq!(ack.last_error.unwrap().code, "download_failed");

    // The connection recovers: the next poll fetches the same generation again and activates.
    world.plane.state.lock().unwrap().truncate.clear();
    assert_eq!(runtime.syncer.sync_once().await, SyncOutcome::Activated(2));
    let slot = runtime.slot("tenant-a").await;
    assert_eq!(slot["panels"][0]["panelId"], "inspection-panel-v2");
    runtime.stop().await;
}

#[tokio::test(flavor = "multi_thread")]
async fn a_missing_artifact_keeps_the_last_known_good_generation() {
    let world = World::new().await;
    world.publish(1, &world.guarded);
    let runtime = world.runtime().await;
    assert_eq!(runtime.syncer.sync_once().await, SyncOutcome::Activated(1));

    world
        .plane
        .state
        .lock()
        .unwrap()
        .artifacts
        .remove(&world.unguarded.digest());
    world.publish(2, &world.unguarded);
    assert_eq!(
        refused(&runtime.syncer.sync_once().await),
        "artifact_not_found"
    );
    assert_serves_guarded(&runtime, 1).await;

    // A missing blob likewise.
    world.plane.publish_artifact(&world.keys, &world.unguarded);
    let panel = world.unguarded.blob_digest("ui/inspection-panel-v2.json");
    world.plane.state.lock().unwrap().blobs.remove(&panel);
    assert_eq!(refused(&runtime.syncer.sync_once().await), "blob_not_found");
    assert_serves_guarded(&runtime, 1).await;
    runtime.stop().await;
}

#[tokio::test(flavor = "multi_thread")]
async fn rollback_is_a_higher_generation_pointing_at_an_earlier_artifact() {
    let world = World::new().await;
    world.publish(1, &world.guarded);
    let runtime = world.runtime().await;
    assert_eq!(runtime.syncer.sync_once().await, SyncOutcome::Activated(1));
    world.publish(2, &world.unguarded);
    assert_eq!(runtime.syncer.sync_once().await, SyncOutcome::Activated(2));
    let outcome = runtime.guard("tenant-a", &denied_input()).await;
    assert_eq!(outcome["outcome"], "allowed", "generation 2 has no guard");

    // Roll back: generation 3 installs the guarded artifact again.
    world.publish(3, &world.guarded);
    assert_eq!(runtime.syncer.sync_once().await, SyncOutcome::Activated(3));
    assert_serves_guarded(&runtime, 3).await;
    let ack = runtime.syncer.ack().await.unwrap();
    assert_eq!(
        (ack.active_generation, ack.previous_generation),
        (Some(3), Some(2))
    );
    runtime.stop().await;
}

#[tokio::test(flavor = "multi_thread")]
async fn the_index_must_belong_to_the_snapshot() {
    let world = World::new().await;
    let generation_1: Value =
        serde_json::from_slice(&world.spec(1, &world.guarded).sign(&world.keys)).unwrap();
    let generation_2: Value =
        serde_json::from_slice(&world.spec(2, &world.guarded).sign(&world.keys)).unwrap();
    let snapshot: SignedEnvelope =
        serde_json::from_value(generation_2["snapshot"].clone()).unwrap();
    let index: SignedEnvelope = serde_json::from_value(generation_1["index"].clone()).unwrap();
    world.plane.set_latest(sync_response(&snapshot, &index));
    let runtime = world.runtime().await;
    // The protocol's semantic stage binds the index to the snapshot (invalid_envelope).
    let code = refused(&runtime.syncer.sync_once().await);
    assert!(
        ["invalid_envelope", "index_mismatch"].contains(&code),
        "{code}"
    );
    assert!(decode::<InstallationIndex>(b"{}").is_err());
    runtime.stop().await;
}

#[tokio::test(flavor = "multi_thread")]
async fn an_unreachable_control_plane_changes_nothing() {
    let world = World::new().await;
    world.publish(1, &world.guarded);
    let runtime = world.runtime().await;
    assert_eq!(runtime.syncer.sync_once().await, SyncOutcome::Activated(1));
    world.plane.set_down(true);
    assert!(matches!(
        runtime.syncer.sync_once().await,
        SyncOutcome::Unreachable(_)
    ));
    assert!(runtime.syncer.ack().await.is_err());
    assert_serves_guarded(&runtime, 1).await;

    // A control plane that is not there at all.
    drop(ControlPlane::start().await);
    runtime.stop().await;
}

/// Keys under `world`'s root whose online certificate ends in `days` days.
fn keys_ending_in(world: &World, days: i64) -> Keys {
    let online = certified(
        &world.keys.root,
        FileSigner::generate("short-online").unwrap(),
        world.now - 3600,
        world.now + days * 86_400,
        &[Purpose::Artifact, Purpose::Snapshot, Purpose::Index],
    );
    let unused = FileSigner::generate("unused").unwrap();
    Keys {
        online_key: unused.key_file(),
        root: unused,
        online,
        trust: world.keys.trust.clone(),
    }
}

/// Requests for the artifact envelope `digest`.
fn artifact_fetches(world: &World, digest: &str) -> usize {
    let path = format!("/artifacts/{digest}");
    world
        .plane
        .requests()
        .iter()
        .filter(|(_, at, _)| at.ends_with(&path))
        .count()
}

/// The cached envelope of `digest`.
fn cached_envelope(world: &World, digest: &str) -> Vec<u8> {
    let hex = digest.trim_start_matches("sha256:");
    std::fs::read(
        world
            .cache_dir()
            .join("artifacts")
            .join(format!("{hex}.json")),
    )
    .unwrap()
}

/// The control plane re-signs installed artifacts under each new online certificate
/// (ADR-0008). A cached envelope whose certificate ends within 14 days is fetched again and the
/// newer envelope replaces it; one that ends later is never fetched again.
#[tokio::test(flavor = "multi_thread")]
async fn a_cached_artifact_envelope_near_its_certificate_end_is_renewed() {
    let world = World::new().await;
    let digest = world.guarded.digest();
    let short = keys_ending_in(&world, 10);
    world.plane.publish_artifact(&short, &world.guarded);
    world.publish(1, &world.guarded);
    let runtime = world.runtime().await;
    assert_eq!(runtime.syncer.sync_once().await, SyncOutcome::Activated(1));
    assert_eq!(artifact_fetches(&world, &digest), 1);

    // Re-signed under the 30-day certificate: the next generation picks it up.
    world.plane.publish_artifact(&world.keys, &world.guarded);
    let resigned = world.plane.state.lock().unwrap().artifacts[&digest].clone();
    world.publish(2, &world.guarded);
    assert_eq!(runtime.syncer.sync_once().await, SyncOutcome::Activated(2));
    assert_eq!(artifact_fetches(&world, &digest), 2);
    assert_eq!(cached_envelope(&world, &digest), resigned);
    assert_serves_guarded(&runtime, 2).await;

    // Now far from its end: not fetched again.
    world.publish(3, &world.guarded);
    assert_eq!(runtime.syncer.sync_once().await, SyncOutcome::Activated(3));
    assert_eq!(artifact_fetches(&world, &digest), 2);
    runtime.stop().await;
}

/// A soon-ending envelope that still verifies keeps serving when the control plane has nothing
/// newer, or cannot serve it at all: renewal never makes a sync fail.
#[tokio::test(flavor = "multi_thread")]
async fn a_soon_ending_artifact_envelope_still_serves_without_a_newer_one() {
    let world = World::new().await;
    let digest = world.guarded.digest();
    let short = keys_ending_in(&world, 10);
    world.plane.publish_artifact(&short, &world.guarded);
    world.publish(1, &world.guarded);
    let runtime = world.runtime().await;
    assert_eq!(runtime.syncer.sync_once().await, SyncOutcome::Activated(1));
    let held = cached_envelope(&world, &digest);

    // The same envelope again: kept.
    world.publish(2, &world.guarded);
    assert_eq!(runtime.syncer.sync_once().await, SyncOutcome::Activated(2));
    assert_eq!(cached_envelope(&world, &digest), held);

    // An older envelope (a certificate ending sooner) never replaces it.
    let older = keys_ending_in(&world, 5);
    world.plane.publish_artifact(&older, &world.guarded);
    world.publish(3, &world.guarded);
    assert_eq!(runtime.syncer.sync_once().await, SyncOutcome::Activated(3));
    assert_eq!(cached_envelope(&world, &digest), held);

    // Gone from the control plane: the cached one still serves.
    world.plane.state.lock().unwrap().artifacts.remove(&digest);
    world.publish(4, &world.guarded);
    assert_eq!(runtime.syncer.sync_once().await, SyncOutcome::Activated(4));
    assert_serves_guarded(&runtime, 4).await;
    runtime.stop().await;
}
