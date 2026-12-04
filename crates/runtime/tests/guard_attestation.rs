//! Guard attestations (ADR-0021): the readiness route and the evaluation receipt header of a
//! managed runtime. A readiness attestation names the instance, its boot, the served generation,
//! the lease and the guard set (by artifact digest); only an active generation within its lease
//! attests. An evaluation receipt binds the request body digest, trace id, generation, guard set
//! and outcome. A restart keeps the instance id and changes the boot id.
#![allow(
    clippy::expect_used,
    clippy::panic,
    clippy::unwrap_used,
    reason = "integration tests"
)]

mod managed_support;
mod support;

use eachform_protocol::attestation::{
    ATTESTATION_HEADER, AttestationKey, GuardSetMember, guard_set_digest, open,
};
use eachform_runtime::clock::ManualClock;
use eachform_runtime::managed::SyncOutcome;
use managed_support::{APP, ENV_NAME, LEASE, Managed, World, allowed_input, envelope};
use serde_json::{Value, json};
use support::{SECRET, TRACE_ID, denied_input};

const CHALLENGE: &str = "00112233445566778899aabbccddeeff";

fn key() -> AttestationKey {
    AttestationKey::derive(&SECRET).unwrap()
}

async fn readiness(runtime: &Managed, tenant: &str) -> support::Reply {
    let body = serde_json::to_vec(
        &json!({ "tenant": tenant, "hook": "job.beforeComplete", "challenge": CHALLENGE }),
    )
    .unwrap();
    runtime.signed("POST", "/v1/guard-readiness", &body).await
}

async fn ready(runtime: &Managed, tenant: &str) -> Value {
    let reply = readiness(runtime, tenant).await;
    assert_eq!(reply.status, 200, "{}", reply.text());
    let token = reply.json()["attestation"].as_str().unwrap().to_owned();
    open(&key(), &token).expect("the readiness attestation verifies")
}

fn guard_set(world: &World) -> String {
    guard_set_digest(&[GuardSetMember {
        feature: "installation-compliance".into(),
        artifact: world.guarded.digest(),
    }])
    .unwrap()
}

#[tokio::test(flavor = "multi_thread")]
async fn readiness_names_the_generation_lease_guard_set_and_boot() {
    let world = World::new().await;
    world.publish(4, &world.guarded);
    let runtime = world.runtime().await;
    // Nothing active yet: no readiness.
    let reply = readiness(&runtime, "tenant-a").await;
    assert_eq!(
        (reply.status, reply.json()["error"].clone()),
        (503, json!("state_unknown"))
    );
    assert_eq!(runtime.syncer.sync_once().await, SyncOutcome::Activated(4));

    let attested = ready(&runtime, "tenant-a").await;
    assert_eq!(attested["kind"], "readiness");
    assert_eq!(attested["app"], APP);
    assert_eq!(attested["environment"], ENV_NAME);
    assert_eq!(attested["tenant"], "tenant-a");
    assert_eq!(attested["hook"], "job.beforeComplete");
    assert_eq!(attested["generation"], 4);
    assert_eq!(attested["guardSet"], guard_set(&world));
    assert_eq!(
        attested["guards"],
        json!([{ "feature": "installation-compliance", "artifact": world.guarded.digest() }])
    );
    assert_eq!(attested["leaseNotAfter"], world.now + LEASE);
    assert_eq!(attested["challenge"], CHALLENGE);
    assert_eq!(attested["killSwitchDeny"], false);
    assert_eq!(attested["boot"], runtime.runtime.boot_id());
    let instance = attested["instance"].as_str().unwrap().to_owned();
    assert!(instance.starts_with("rt-"), "{instance}");

    // A tenant without the guard attests the empty guard set.
    let other = ready(&runtime, "tenant-b").await;
    assert_eq!(other["guardSet"], guard_set_digest(&[]).unwrap());

    // Malformed requests are refused.
    for body in [
        json!({ "tenant": "tenant-a", "hook": "job.beforeComplete", "challenge": "short" }),
        json!({ "tenant": "tenant-a", "hook": "job.beforeComplete" }),
        json!({ "tenant": "tenant-a", "hook": "nope", "challenge": CHALLENGE }),
    ] {
        let reply = runtime
            .signed(
                "POST",
                "/v1/guard-readiness",
                &serde_json::to_vec(&body).unwrap(),
            )
            .await;
        assert_eq!(reply.status, 400, "{body}");
    }

    // At notAfter the instance no longer attests.
    runtime.clock.advance(LEASE);
    let reply = readiness(&runtime, "tenant-a").await;
    assert_eq!(
        (reply.status, reply.json()["error"].clone()),
        (503, json!("snapshot_expired"))
    );

    // A restart keeps the instance id and draws a new boot id.
    let clock = ManualClock::new(world.now);
    runtime.stop().await;
    let restarted = Managed::start(world.config(), clock).await;
    let again = ready(&restarted, "tenant-a").await;
    assert_eq!(again["instance"], instance.as_str());
    assert_ne!(again["boot"], attested["boot"]);
    assert_eq!(again["generation"], 4);
    restarted.stop().await;
}

#[tokio::test(flavor = "multi_thread")]
async fn every_evaluation_carries_a_receipt_bound_to_the_request() {
    let world = World::new().await;
    world.publish(2, &world.guarded);
    let runtime = world.runtime().await;
    assert_eq!(runtime.syncer.sync_once().await, SyncOutcome::Activated(2));

    for (input, outcome) in [(allowed_input(), "allowed"), (denied_input(), "denied")] {
        let body = envelope("tenant-a", &input);
        let reply = runtime.signed("POST", "/v1/evaluate-guard", &body).await;
        assert_eq!(reply.status, 200);
        let token = reply
            .headers
            .iter()
            .find(|(name, _)| name.eq_ignore_ascii_case(ATTESTATION_HEADER))
            .map(|(_, value)| value.clone())
            .expect("receipt header");
        let receipt = open(&key(), &token).expect("the receipt verifies");
        assert_eq!(receipt["kind"], "evaluation");
        assert_eq!(receipt["outcome"], outcome);
        assert_eq!(reply.json()["outcome"], outcome);
        assert_eq!(receipt["generation"], 2);
        assert_eq!(receipt["guardSet"], guard_set(&world));
        assert_eq!(receipt["traceId"], TRACE_ID);
        assert_eq!(receipt["tenant"], "tenant-a");
        assert_eq!(
            receipt["request"],
            eachform_protocol::signing::body_sha256_hex(&body)
        );
        assert_eq!(receipt["leaseNotAfter"], world.now + LEASE);
    }

    // The kill switch: a deny makes readiness say so; a disable with overrideRequired removes
    // the guard from the guard set the receipt names.
    let policy = world.dir.path().join("eachform.policy.json");
    std::fs::write(
        &policy,
        serde_json::to_vec(&json!({ "protocol": 1, "deny": [{ "feature": "installation-compliance", "tenant": "tenant-a", "hook": "job.beforeComplete", "reason": "Incident 42" }] })).unwrap(),
    )
    .unwrap();
    runtime.runtime.set_kill_switch_file(&policy);
    assert_eq!(ready(&runtime, "tenant-a").await["killSwitchDeny"], true);
    assert_eq!(ready(&runtime, "tenant-b").await["killSwitchDeny"], false);
    std::fs::write(
        &policy,
        serde_json::to_vec(&json!({ "protocol": 1, "disable": [{ "feature": "installation-compliance", "tenant": "tenant-a", "overrideRequired": true, "reason": "Rollout halted" }] })).unwrap(),
    )
    .unwrap();
    assert!(runtime.runtime.poll_kill_switch());
    let attested = ready(&runtime, "tenant-a").await;
    assert_eq!(attested["guardSet"], guard_set_digest(&[]).unwrap());
    assert_eq!(attested["killSwitchDeny"], false);
    let reply = runtime
        .signed(
            "POST",
            "/v1/evaluate-guard",
            &envelope("tenant-a", &denied_input()),
        )
        .await;
    let token = reply
        .headers
        .iter()
        .find(|(name, _)| name.eq_ignore_ascii_case(ATTESTATION_HEADER))
        .map(|(_, value)| value.clone())
        .unwrap();
    let receipt = open(&key(), &token).unwrap();
    assert_eq!(
        (receipt["outcome"].clone(), receipt["guardSet"].clone()),
        (json!("allowed"), json!(guard_set_digest(&[]).unwrap()))
    );
    runtime.stop().await;
}
