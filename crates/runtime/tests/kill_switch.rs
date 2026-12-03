//! The host-local kill switch (`adaptive.policy.json`) in local and managed mode: `deny`,
//! `disable`, `overrideRequired`, an invalid file at start and later, offline operation, and
//! its report in the ack.
#![allow(
    clippy::expect_used,
    clippy::panic,
    clippy::unwrap_used,
    reason = "integration tests"
)]

mod managed_support;
mod support;

use adaptive_runtime::clock::ManualClock;
use adaptive_runtime::managed::SyncOutcome;
use managed_support::{Managed, World, allowed_input};
use serde_json::json;
use support::{Fixture, Server, denied_input, envelope, slot_request};

const EVALUATE_PATH: &str = "/v1/evaluate-guard";
const RESOLVE_PATH: &str = "/v1/resolve-slot";

fn write_policy(path: &std::path::Path, policy: &serde_json::Value) {
    std::fs::write(path, serde_json::to_vec(policy).unwrap()).unwrap();
}

#[tokio::test(flavor = "multi_thread")]
async fn local_mode_deny_and_disable() {
    let server = Server::start(Fixture::new()).await;
    let policy = server.fixture.root().join("adaptive.policy.json");
    write_policy(&policy, &json!({ "protocol": 1 }));
    server.runtime.set_kill_switch_file(&policy);
    let outcome = server
        .post_ok(EVALUATE_PATH, &envelope("tenant-a", &allowed_input()))
        .await;
    assert_eq!(outcome["outcome"], "allowed");

    // deny: forced denial with reason code kill_switch; other tenants unaffected.
    write_policy(
        &policy,
        &json!({ "protocol": 1, "deny": [{ "feature": "installation-compliance", "tenant": "tenant-a", "hook": "job.beforeComplete", "reason": "Incident 42" }] }),
    );
    assert!(server.runtime.poll_kill_switch());
    let outcome = server
        .post_ok(EVALUATE_PATH, &envelope("tenant-a", &allowed_input()))
        .await;
    assert_eq!(outcome["outcome"], "denied", "{outcome}");
    assert_eq!(
        outcome["reasons"],
        json!([{ "feature": "installation-compliance", "reasonCode": "kill_switch", "message": "Incident 42" }])
    );
    let outcome = server
        .post_ok(EVALUATE_PATH, &envelope("tenant-c", &allowed_input()))
        .await;
    assert_eq!(outcome["outcome"], "allowed");
    // A deny does not hide UI.
    let slot = server
        .post_ok(
            RESOLVE_PATH,
            &slot_request("tenant-a", &json!({ "jobId": "job_123" })),
        )
        .await;
    assert_eq!(slot["panels"].as_array().unwrap().len(), 1);

    // disable without overrideRequired on a feature with a guard: ignored and reported.
    write_policy(
        &policy,
        &json!({ "protocol": 1, "disable": [{ "feature": "installation-compliance", "reason": "Rollout halted" }] }),
    );
    assert!(server.runtime.poll_kill_switch());
    let (code, _) = server.runtime.kill_switch_error().unwrap();
    assert_eq!(code, "kill_switch_override_required");
    let outcome = server
        .post_ok(EVALUATE_PATH, &envelope("tenant-a", &denied_input()))
        .await;
    assert_eq!(
        outcome["outcome"], "denied",
        "the guard still runs: {outcome}"
    );
    let slot = server
        .post_ok(
            RESOLVE_PATH,
            &slot_request("tenant-a", &json!({ "jobId": "job_123" })),
        )
        .await;
    assert_eq!(slot["panels"].as_array().unwrap().len(), 1);

    // With overrideRequired: the guard is removed and the panel hidden.
    write_policy(
        &policy,
        &json!({ "protocol": 1, "disable": [{ "feature": "installation-compliance", "tenant": "tenant-a", "overrideRequired": true, "reason": "Rollout halted" }] }),
    );
    assert!(server.runtime.poll_kill_switch());
    assert!(server.runtime.kill_switch_error().is_none());
    let outcome = server
        .post_ok(EVALUATE_PATH, &envelope("tenant-a", &denied_input()))
        .await;
    assert_eq!(outcome["outcome"], "allowed", "{outcome}");
    let slot = server
        .post_ok(
            RESOLVE_PATH,
            &slot_request("tenant-a", &json!({ "jobId": "job_123" })),
        )
        .await;
    assert_eq!(slot["panels"], json!([]));
    // Tenant C is not covered by the entry.
    let outcome = server
        .post_ok(EVALUATE_PATH, &envelope("tenant-c", &denied_input()))
        .await;
    assert_eq!(outcome["outcome"], "denied");

    // An invalid file later keeps the previous policy and reports it.
    std::fs::write(&policy, b"{\"protocol\":1,\"disable\":[{}]}").unwrap();
    assert!(
        server.runtime.poll_kill_switch(),
        "a new error is worth an ack"
    );
    assert!(!server.runtime.poll_kill_switch(), "once");
    let (code, _) = server.runtime.kill_switch_error().unwrap();
    assert_eq!(code, "kill_switch_invalid");
    let outcome = server
        .post_ok(EVALUATE_PATH, &envelope("tenant-a", &denied_input()))
        .await;
    assert_eq!(outcome["outcome"], "allowed", "previous policy in force");
    server.stop().await;
}

#[tokio::test(flavor = "multi_thread")]
async fn an_invalid_file_at_start_denies_everything() {
    let server = Server::start(Fixture::new()).await;
    let policy = server.fixture.root().join("adaptive.policy.json");
    std::fs::write(&policy, b"not json").unwrap();
    server.runtime.set_kill_switch_file(&policy);
    let outcome = server
        .post_ok(EVALUATE_PATH, &envelope("tenant-a", &allowed_input()))
        .await;
    assert_eq!(outcome["outcome"], "denied", "{outcome}");
    assert_eq!(outcome["reasons"][0]["reasonCode"], "kill_switch");
    // A tenant without features cannot be denied by feature: the typed `kill_switch`
    // unavailable kind (fails closed; the SDK never bypasses a MACed answer).
    let outcome = server
        .post_ok(EVALUATE_PATH, &envelope("tenant-b", &allowed_input()))
        .await;
    assert_eq!(outcome["outcome"], "unavailable", "{outcome}");
    assert_eq!(outcome["unavailable"]["kind"], "kill_switch");
    let slot = server
        .post_ok(
            RESOLVE_PATH,
            &slot_request("tenant-a", &json!({ "jobId": "job_123" })),
        )
        .await;
    assert_eq!(slot["panels"], json!([]));

    // A missing file at start is the same.
    server
        .runtime
        .set_kill_switch_file(&server.fixture.root().join("missing.json"));
    let outcome = server
        .post_ok(EVALUATE_PATH, &envelope("tenant-a", &allowed_input()))
        .await;
    assert_eq!(outcome["outcome"], "denied");

    // Fixing the file lifts it.
    write_policy(&policy, &json!({ "protocol": 1 }));
    server.runtime.set_kill_switch_file(&policy);
    let outcome = server
        .post_ok(EVALUATE_PATH, &envelope("tenant-a", &allowed_input()))
        .await;
    assert_eq!(outcome["outcome"], "allowed");
    server.stop().await;
}

#[tokio::test(flavor = "multi_thread")]
async fn managed_mode_applies_the_kill_switch_offline_and_reports_it() {
    let world = World::new().await;
    world.publish(1, &world.guarded);
    let policy = world.dir.path().join("adaptive.policy.json");
    write_policy(
        &policy,
        &json!({ "protocol": 1, "deny": [{ "feature": "installation-compliance", "hook": "job.beforeComplete" }] }),
    );
    let runtime =
        Managed::start_with_policy(world.config(), ManualClock::new(world.now), Some(&policy))
            .await;
    assert_eq!(runtime.syncer.sync_once().await, SyncOutcome::Activated(1));

    // Offline: the control plane is gone, the kill switch still applies.
    world.plane.set_down(true);
    let outcome = runtime.guard("tenant-a", &allowed_input()).await;
    assert_eq!(outcome["outcome"], "denied", "{outcome}");
    assert_eq!(outcome["reasons"][0]["reasonCode"], "kill_switch");
    let ack = runtime.syncer.ack_body();
    let status = ack.kill_switch.unwrap();
    assert_eq!(status.entries, 1);
    assert!(status.digest.starts_with("sha256:"));

    // Disabling the guarded feature with overrideRequired lets the operation through and hides
    // the panel, offline as well.
    write_policy(
        &policy,
        &json!({ "protocol": 1, "disable": [{ "feature": "installation-compliance", "overrideRequired": true, "reason": "Vendor incident" }] }),
    );
    assert!(runtime.runtime.poll_kill_switch());
    let outcome = runtime.guard("tenant-a", &denied_input()).await;
    assert_eq!(outcome["outcome"], "allowed", "{outcome}");
    assert_eq!(runtime.slot("tenant-a").await["panels"], json!([]));

    // An invalid policy later is reported in the ack.
    std::fs::write(&policy, b"{").unwrap();
    assert!(
        runtime.runtime.poll_kill_switch(),
        "the binary acks a new error at once"
    );
    world.plane.set_down(false);
    let ack = runtime.syncer.ack().await.unwrap();
    let error = ack.last_error.unwrap();
    assert_eq!(error.code, "kill_switch_invalid");
    assert_eq!(
        ack.kill_switch.unwrap().entries,
        1,
        "previous policy in force"
    );
    let sent = world.plane.acks().pop().unwrap();
    assert_eq!(sent["lastError"]["code"], "kill_switch_invalid");
    assert_eq!(sent["state"], "active");
    runtime.stop().await;
}
