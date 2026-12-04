//! Managed mode over time: atomic activation under load, restart and re-verification of the
//! cache, cold start, control-plane outage, lease expiry and recovery, and the poll loop. The
//! clock is a `ManualClock`; nothing waits on wall time to decide an outcome.
#![allow(
    clippy::expect_used,
    clippy::panic,
    clippy::unwrap_used,
    reason = "integration tests"
)]

mod managed_support;
mod support;

use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Duration;

use eachform_runtime::clock::ManualClock;
use eachform_runtime::managed::{SyncOutcome, Syncer};
use managed_support::{LEASE, Managed, World, allowed_input};
use serde_json::json;
use support::denied_input;

/// Everything a cold or invalid runtime answers: fail closed.
async fn assert_unknown(runtime: &Managed) {
    let outcome = runtime.guard("tenant-b", &allowed_input()).await;
    assert_eq!(outcome["outcome"], "unavailable", "{outcome}");
    assert_eq!(outcome["unavailable"]["kind"], "state_unknown");
    assert_eq!(outcome["generation"], 0);
    let slot = runtime.slot("tenant-a").await;
    assert_eq!(slot["panels"], json!([]));
    let health = runtime.health().await;
    assert_eq!(health["installationState"], "unknown");
    assert_eq!(health["state"], "unknown");
    assert_eq!(health["mode"], "managed");
    let index = runtime.signed("GET", "/v1/installation-index", b"").await;
    assert_eq!(index.status, 404);
}

#[tokio::test(flavor = "multi_thread")]
async fn a_cold_start_without_a_snapshot_fails_closed() {
    let world = World::new().await;
    world.plane.set_down(true);
    let runtime = world.runtime().await;
    assert!(matches!(
        runtime.syncer.sync_once().await,
        SyncOutcome::Unreachable(_)
    ));
    assert_unknown(&runtime).await;

    // The control plane is back but has no snapshot yet: still unknown, never "nothing
    // installed".
    world.plane.set_down(false);
    assert_eq!(runtime.syncer.sync_once().await, SyncOutcome::NoSnapshot);
    assert_unknown(&runtime).await;
    let ack = runtime.syncer.ack().await.unwrap();
    assert_eq!(serde_json::to_value(ack.state).unwrap(), "unknown");
    assert!(ack.active_generation.is_none() && ack.active_snapshot.is_none());
    runtime.stop().await;
}

#[tokio::test(flavor = "multi_thread")]
async fn activation_is_atomic_for_concurrent_requests() {
    let world = World::new().await;
    world.publish(1, &world.guarded);
    let runtime = Arc::new(world.runtime().await);
    assert_eq!(runtime.syncer.sync_once().await, SyncOutcome::Activated(1));

    // Clients hammer the guard and the slot until each has seen generation 2. Generation 1
    // installs the guard (denies) and `inspection-panel`; generation 2 no guard (allows) and
    // `inspection-panel-v2`. A request that mixed the two would break the pairing.
    let swapped = Arc::new(AtomicBool::new(false));
    let mut clients = Vec::new();
    for _ in 0..4 {
        let runtime = Arc::clone(&runtime);
        let swapped = Arc::clone(&swapped);
        clients.push(tokio::spawn(async move {
            let mut seen = Vec::new();
            loop {
                let guard = runtime.guard("tenant-a", &denied_input()).await;
                let slot = runtime.slot("tenant-a").await;
                let pair = (
                    guard["generation"].as_u64().unwrap(),
                    guard["outcome"].as_str().unwrap().to_owned(),
                    slot["generation"].as_u64().unwrap(),
                    slot["panels"][0]["panelId"].as_str().unwrap().to_owned(),
                );
                let done = pair.0 == 2 && pair.2 == 2;
                seen.push(pair);
                if done && swapped.load(Ordering::SeqCst) {
                    return seen;
                }
            }
        }));
    }
    world.publish(2, &world.unguarded);
    assert_eq!(runtime.syncer.sync_once().await, SyncOutcome::Activated(2));
    swapped.store(true, Ordering::SeqCst);
    let mut generations = std::collections::BTreeSet::new();
    for client in clients {
        let seen = tokio::time::timeout(Duration::from_secs(120), client)
            .await
            .expect("clients observe generation 2")
            .unwrap();
        let mut last = 0;
        for (guard_generation, outcome, slot_generation, panel) in seen {
            match guard_generation {
                1 => assert_eq!(outcome, "denied"),
                2 => assert_eq!(outcome, "allowed"),
                other => panic!("generation {other}"),
            }
            match slot_generation {
                1 => assert_eq!(panel, "inspection-panel"),
                2 => assert_eq!(panel, "inspection-panel-v2"),
                other => panic!("generation {other}"),
            }
            // Generations only move forward for each client.
            assert!(guard_generation >= last && slot_generation >= guard_generation);
            last = slot_generation;
            generations.insert(guard_generation);
        }
    }
    assert!(generations.contains(&2));
    Arc::try_unwrap(runtime).ok().unwrap().stop().await;
}

#[tokio::test(flavor = "multi_thread")]
async fn a_restart_restores_and_re_verifies_the_cached_state() {
    let world = World::new().await;
    world.publish(1, &world.guarded);
    let first = world.runtime().await;
    assert_eq!(first.syncer.sync_once().await, SyncOutcome::Activated(1));
    world.publish(2, &world.unguarded);
    assert_eq!(first.syncer.sync_once().await, SyncOutcome::Activated(2));
    let instance = first.syncer.instance_id().to_owned();
    first.stop().await;

    // Offline restart: generation 2 is restored from the cache alone.
    world.plane.set_down(true);
    let second = world.runtime().await;
    let health = second.health().await;
    assert_eq!(
        (health["generation"].as_u64(), health["state"].as_str()),
        (Some(2), Some("active"))
    );
    let slot = second.slot("tenant-a").await;
    assert_eq!(slot["panels"][0]["panelId"], "inspection-panel-v2");
    assert_eq!(second.syncer.instance_id(), instance, "stable instance id");
    let ack = second.syncer.ack_body();
    assert_eq!(
        (ack.active_generation, ack.previous_generation),
        (Some(2), Some(1))
    );
    assert!(ack.last_error.is_none());
    second.stop().await;

    // A tampered blob of generation 2: refused on restore, generation 1 (previous) serves.
    let panel = world.unguarded.blob_digest("ui/inspection-panel-v2.json");
    let blob = world
        .cache_dir()
        .join("blobs")
        .join(panel.trim_start_matches("sha256:"));
    std::fs::write(&blob, b"{\"tampered\":true}").unwrap();
    let third = world.runtime().await;
    let outcome = third.guard("tenant-a", &denied_input()).await;
    assert_eq!(
        (outcome["outcome"].as_str(), outcome["generation"].as_u64()),
        (Some("denied"), Some(1))
    );
    let ack = third.syncer.ack_body();
    assert_eq!(serde_json::to_value(ack.state).unwrap(), "error");
    assert_eq!(ack.active_generation, Some(1));
    let error = ack.last_error.unwrap();
    assert_eq!(
        (error.code.as_str(), error.generation),
        ("blob_mismatch", Some(2))
    );

    // Back online: generation 2 is not a replay (it is the highest ever activated, with the
    // same digest); the corrupt blob is fetched again and generation 2 activates.
    world.plane.set_down(false);
    assert_eq!(third.syncer.sync_once().await, SyncOutcome::Activated(2));
    assert!(third.syncer.ack_body().last_error.is_none());
    third.stop().await;
}

#[tokio::test(flavor = "multi_thread")]
async fn a_cache_that_fails_verification_entirely_starts_unknown() {
    let world = World::new().await;
    world.publish(1, &world.guarded);
    let first = world.runtime().await;
    assert_eq!(first.syncer.sync_once().await, SyncOutcome::Activated(1));
    first.stop().await;

    // Flip a byte in the cached snapshot signature: the only generation no longer verifies.
    let cached = world.cache_dir().join("generations/1/sync.json");
    let mut response: serde_json::Value =
        serde_json::from_slice(&std::fs::read(&cached).unwrap()).unwrap();
    let signature = response["snapshot"]["signature"]["value"]
        .as_str()
        .unwrap()
        .to_owned();
    let flipped = if signature.starts_with('A') { "B" } else { "A" };
    response["snapshot"]["signature"]["value"] = json!(format!("{flipped}{}", &signature[1..]));
    std::fs::write(&cached, serde_json::to_vec(&response).unwrap()).unwrap();

    world.plane.set_down(true);
    let second = world.runtime().await;
    assert_unknown(&second).await;
    let ack = second.syncer.ack_body();
    assert_eq!(ack.last_error.unwrap().code, "signature_invalid");

    // A tampered snapshot that still verifies is impossible; a replaced generation number is
    // caught too (it is a different, unsigned document).
    world.plane.set_down(false);
    assert_eq!(second.syncer.sync_once().await, SyncOutcome::Activated(1));
    second.stop().await;
}

#[tokio::test(flavor = "multi_thread")]
async fn an_outage_within_the_lease_keeps_serving_and_expiry_fails_closed_until_recovery() {
    let world = World::new().await;
    world.publish(1, &world.guarded);
    let runtime = world.runtime().await;
    assert_eq!(runtime.syncer.sync_once().await, SyncOutcome::Activated(1));

    // The control plane goes away; one second before notAfter everything still works.
    world.plane.set_down(true);
    runtime.clock.advance(LEASE - 1);
    assert!(matches!(
        runtime.syncer.sync_once().await,
        SyncOutcome::Unreachable(_)
    ));
    let outcome = runtime.guard("tenant-a", &denied_input()).await;
    assert_eq!(outcome["outcome"], "denied");
    let outcome = runtime.guard("tenant-a", &allowed_input()).await;
    assert_eq!(outcome["outcome"], "allowed");
    assert_eq!(runtime.health().await["state"], "active");

    // At notAfter: guards unavailable (snapshot_expired), slots empty, health expired.
    runtime.clock.advance(1);
    for tenant in ["tenant-a", "tenant-b"] {
        let outcome = runtime.guard(tenant, &allowed_input()).await;
        assert_eq!(outcome["outcome"], "unavailable", "{outcome}");
        assert_eq!(outcome["unavailable"]["kind"], "snapshot_expired");
        assert_eq!(outcome["generation"], 1);
    }
    let slot = runtime.slot("tenant-a").await;
    assert_eq!(
        (slot["panels"].clone(), slot["generation"].clone()),
        (json!([]), json!(1))
    );
    let health = runtime.health().await;
    assert_eq!(health["installationState"], "known");
    assert_eq!(health["state"], "expired");
    assert_eq!(health["generation"], 1);
    let ack = runtime.syncer.ack_body();
    assert_eq!(serde_json::to_value(ack.state).unwrap(), "expired");
    assert_eq!(ack.active_generation, Some(1));
    // The index is still served (the SDK checks notAfter itself).
    let index = runtime.signed("GET", "/v1/installation-index", b"").await;
    assert_eq!(index.status, 200);

    // A restart while expired restores the snapshot as expired, not unknown.
    let expired_clock = runtime.clock.clone();
    let restarted = Managed::start(world.config(), expired_clock).await;
    assert_eq!(restarted.health().await["state"], "expired");
    restarted.stop().await;

    // Recovery: the control plane is back with a fresh generation.
    world.plane.set_down(false);
    let mut spec = world.spec(2, &world.guarded);
    spec.issued_at = runtime.clock.now_seconds();
    world.plane.set_latest(spec.sign(&world.keys));
    assert_eq!(runtime.syncer.sync_once().await, SyncOutcome::Activated(2));
    let outcome = runtime.guard("tenant-a", &denied_input()).await;
    assert_eq!(
        (outcome["outcome"].as_str(), outcome["generation"].as_u64()),
        (Some("denied"), Some(2))
    );
    assert_eq!(runtime.health().await["state"], "active");
    runtime.stop().await;
}

#[tokio::test(flavor = "multi_thread")]
async fn an_expired_generation_stays_expired_when_the_clock_steps_back() {
    let world = World::new().await;
    world.publish(1, &world.guarded);
    let runtime = world.runtime().await;
    assert_eq!(runtime.syncer.sync_once().await, SyncOutcome::Activated(1));

    // The lease ends: generation 1 is expired.
    runtime.clock.advance(LEASE);
    let outcome = runtime.guard("tenant-a", &allowed_input()).await;
    assert_eq!(
        outcome["unavailable"]["kind"], "snapshot_expired",
        "{outcome}"
    );

    // The wall clock then steps back before notAfter (an NTP or VM clock correction). The
    // expired generation must not become eligible again: guards stay unavailable, slots empty.
    runtime.clock.advance(-2);
    for tenant in ["tenant-a", "tenant-b"] {
        let outcome = runtime.guard(tenant, &allowed_input()).await;
        assert_eq!(outcome["outcome"], "unavailable", "{outcome}");
        assert_eq!(outcome["unavailable"]["kind"], "snapshot_expired");
        assert_eq!(outcome["generation"], 1);
    }
    let slot = runtime.slot("tenant-a").await;
    assert_eq!(slot["panels"], json!([]));
    assert_eq!(runtime.health().await["state"], "expired");
    let ack = runtime.syncer.ack_body();
    assert_eq!(serde_json::to_value(ack.state).unwrap(), "expired");

    // Re-syncing the same, already expired generation changes nothing.
    assert!(matches!(
        runtime.syncer.sync_once().await,
        SyncOutcome::NotModified | SyncOutcome::NoOp
    ));
    let outcome = runtime.guard("tenant-a", &allowed_input()).await;
    assert_eq!(
        outcome["unavailable"]["kind"], "snapshot_expired",
        "{outcome}"
    );

    // A fresh, verified generation activates and is served normally.
    let mut spec = world.spec(2, &world.guarded);
    spec.issued_at = runtime.clock.now_seconds();
    world.plane.set_latest(spec.sign(&world.keys));
    assert_eq!(runtime.syncer.sync_once().await, SyncOutcome::Activated(2));
    let outcome = runtime.guard("tenant-a", &denied_input()).await;
    assert_eq!(
        (outcome["outcome"].as_str(), outcome["generation"].as_u64()),
        (Some("denied"), Some(2))
    );
    let outcome = runtime.guard("tenant-a", &allowed_input()).await;
    assert_eq!(outcome["outcome"], "allowed", "{outcome}");
    assert_eq!(runtime.health().await["state"], "active");
    runtime.stop().await;
}

/// Read the manual clock (the trait method, named for readability).
trait NowSeconds {
    fn now_seconds(&self) -> i64;
}

impl NowSeconds for ManualClock {
    fn now_seconds(&self) -> i64 {
        eachform_runtime::clock::Clock::now(self)
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn an_unsafe_cache_dir_is_refused() {
    use std::os::unix::fs::PermissionsExt as _;
    let world = World::new().await;
    std::fs::create_dir_all(world.cache_dir()).unwrap();
    std::fs::set_permissions(world.cache_dir(), std::fs::Permissions::from_mode(0o777)).unwrap();
    let runtime = eachform_runtime::api::Runtime::start_managed(
        support::keys(),
        eachform_runtime::sandbox::SandboxEngine::new(Default::default()).unwrap(),
        support::test_options(),
        Arc::new(ManualClock::new(world.now)),
    );
    let error = Syncer::start(runtime, world.config()).await.unwrap_err();
    assert!(
        error.to_string().contains("writable by group or others"),
        "{error}"
    );
}

#[tokio::test(flavor = "multi_thread")]
async fn the_poll_loop_activates_acknowledges_and_stops() {
    let world = World::new().await;
    world.publish(1, &world.guarded);
    let mut config = world.config();
    config.poll_interval = Duration::from_secs(3600);
    let runtime = Managed::start(config, ManualClock::new(world.now)).await;
    let (stop, stopped) = tokio::sync::watch::channel(false);
    let looping = tokio::spawn(runtime.syncer.clone().run(stopped));
    // Wait (bounded) for the first iteration's activation and ack.
    let acked = tokio::time::timeout(Duration::from_secs(120), async {
        loop {
            if world
                .plane
                .acks()
                .iter()
                .any(|ack| ack["activeGeneration"] == 1)
            {
                return;
            }
            tokio::task::yield_now().await;
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    })
    .await;
    assert!(acked.is_ok(), "the loop activates and acks generation 1");
    stop.send(true).unwrap();
    tokio::time::timeout(Duration::from_secs(30), looping)
        .await
        .expect("the loop stops")
        .unwrap();
    runtime.stop().await;
}

/// Waits (bounded, generously) until the fake control plane has received an ack matching `want`.
async fn wait_for_ack(world: &World, what: &str, want: impl Fn(&serde_json::Value) -> bool) {
    let found = tokio::time::timeout(Duration::from_secs(120), async {
        while !world.plane.acks().iter().any(&want) {
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    })
    .await;
    assert!(found.is_ok(), "{what}");
}

/// Acks sent while the control plane is down are lost, and nothing about the generation changes
/// when it is back (304), so the loop must ack on reconnection and on a state change, not only at
/// the heartbeat (300 s): otherwise the control plane shows a stale state (an expired lease, a
/// kill switch set offline) for minutes after an outage.
#[tokio::test]
async fn the_poll_loop_acks_a_state_change_and_again_after_an_outage() {
    let world = World::new().await;
    world.publish(1, &world.guarded);
    let mut config = world.config();
    config.poll_interval = Duration::from_millis(50);
    config.max_backoff = Duration::from_millis(50);
    config.heartbeat_interval = Duration::from_secs(3600);
    let runtime = Managed::start(config, ManualClock::new(world.now)).await;
    let (stop, stopped) = tokio::sync::watch::channel(false);
    let looping = tokio::spawn(runtime.syncer.clone().run(stopped));
    wait_for_ack(&world, "generation 1 is acknowledged", |ack| {
        ack["activeGeneration"] == 1 && ack["state"] == "active"
    })
    .await;

    // The lease ends while the control plane is down: the `expired` ack is lost.
    world.plane.set_down(true);
    let polled = world.plane.requests().len();
    runtime.clock.advance(LEASE + 1);
    // A few polls fail (the fake records them, then drops the connection).
    let failed = tokio::time::timeout(Duration::from_secs(120), async {
        while world.plane.requests().len() < polled + 3 {
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    })
    .await;
    assert!(
        failed.is_ok(),
        "the loop keeps polling while the plane is down"
    );
    assert!(
        !world
            .plane
            .acks()
            .iter()
            .any(|ack| ack["state"] == "expired")
    );

    // Back up: the very next poll (a 304, nothing new) reports `expired` at once.
    world.plane.set_down(false);
    wait_for_ack(
        &world,
        "the expired state is acknowledged after the outage",
        |ack| ack["state"] == "expired" && ack["activeGeneration"] == 1,
    )
    .await;
    stop.send(true).unwrap();
    tokio::time::timeout(Duration::from_secs(30), looping)
        .await
        .expect("the loop stops")
        .unwrap();
    runtime.stop().await;
}
