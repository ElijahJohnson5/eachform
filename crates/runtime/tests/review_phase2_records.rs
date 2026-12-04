//! WP-P2R security review of Phase 2: runtime side (`docs/phase2/security-review.md`).
//!
//! `WP-P2R finding N: …` tests are `#[ignore]`d: each asserts the property the review expected
//! and fails on the reviewed revision (`cargo nextest run --run-ignored only`). The other tests
//! pin record-source properties that held.
#![allow(
    clippy::expect_used,
    clippy::panic,
    clippy::unwrap_used,
    reason = "integration tests; clippy.toml's allow-*-in-tests only covers #[test] fns"
)]

mod support;

use serde_json::{Value, json};
use support::{Fixture, Server};

const PANEL: &str = "features/installation-compliance/ui/inspection-panel.json";

/// `/root/children/2`: the form in the Phase 2 fixture tree.
fn form(tree: &Value) -> Value {
    tree["root"]["children"][2].clone()
}

/// Panels resolved for `tenant` and `slot_context` (the body of a signed `resolve-slot`).
async fn panels(server: &Server, tenant: &str, slot_context: &Value) -> Vec<Value> {
    let body = server
        .post_ok(
            "/v1/resolve-slot",
            &support::slot_request(tenant, slot_context),
        )
        .await;
    body["panels"].as_array().unwrap().clone()
}

/// A fixture whose panel record source and `saveRecord` use `id`.
fn with_record_id(id: &Value) -> Fixture {
    let fixture = Fixture::phase2();
    fixture.edit_json(PANEL, |tree| {
        tree["data"]["inspection"]["record"]["id"] = id.clone();
        tree["root"]["children"][2]["submit"]["saveRecord"]["id"] = id.clone();
    });
    fixture.refresh_digests();
    fixture
}

#[tokio::test]
async fn record_ids_come_only_from_the_slot_context_and_must_be_record_ids() {
    let server = Server::start(Fixture::phase2()).await;
    for (slot_context, served) in [
        (json!({ "jobId": "job_123" }), true),
        (json!({ "jobId": "JOB-123_x" }), true),
        // Separators, dots, percent-escapes, Unicode confusables and over-long ids never reach
        // the SDK as record ids (the panel is withheld, not rewritten).
        (json!({ "jobId": "job/../x" }), false),
        (json!({ "jobId": "job%2Fx" }), false),
        (json!({ "jobId": ".." }), false),
        (json!({ "jobId": "job\u{0130}" }), false),
        (json!({ "jobId": "j\u{FF4F}b" }), false),
        (json!({ "jobId": "job 1" }), false),
        (json!({ "jobId": "j".repeat(65) }), false),
    ] {
        let found = panels(&server, "tenant-a", &slot_context).await;
        assert_eq!(found.len(), usize::from(served), "{slot_context}");
        if served {
            let id = &slot_context["jobId"];
            assert_eq!(found[0]["data"]["inspection"]["record"]["id"], *id);
            assert_eq!(
                found[0]["forms"]["inspection"]["saveRecord"]["id"], *id,
                "the form saves exactly the record its source reads"
            );
        }
    }
    server.stop().await;
}

#[tokio::test]
async fn a_record_id_bound_to_a_missing_slot_member_withholds_the_panel() {
    // `slot.job` is not a member of the slot context: `null`, never an empty or default id.
    let fixture = with_record_id(&json!({ "bind": "slot.job" }));
    let server = Server::start(fixture).await;
    assert!(
        panels(&server, "tenant-a", &json!({ "jobId": "job_123" }))
            .await
            .is_empty()
    );
    server.stop().await;
}

#[tokio::test]
async fn a_tenant_without_the_installation_gets_no_record_reads() {
    let server = Server::start(Fixture::phase2()).await;
    // Tenant B has no installation; tenant D lacks the action grant; tenant C has no grants.
    for tenant in ["tenant-b", "tenant-c", "tenant-d"] {
        assert!(
            panels(&server, tenant, &json!({ "jobId": "job_123" }))
                .await
                .is_empty(),
            "{tenant}"
        );
    }
    server.stop().await;
}

/// WP-P2R finding 2 (runtime side): nothing tied a record source to a grant or a host
/// authorization. A record-only panel (no resource whose per-actor `authorize` covers the record
/// id) loaded and was served for any slot context of every installed tenant, because declaring a
/// collection in the feature's own storage was its grant.
///
/// Fixed (H6, ADR-0012): collections are granted explicitly per installation
/// (`local-installation-config` `collections`, absent = none), and the runtime withholds every
/// panel that reads or saves an ungranted collection. Where the installation grants it, the
/// runtime cannot know the actor: the host SDK asks the slot's `records.authorize` hook for every
/// read and write and refuses record panels in slots without one (`review-phase2.test.ts`,
/// finding 2). The review's assertion (never served) is adjusted to the runtime's share: served
/// only to tenants whose installation grants the collection.
#[tokio::test]
async fn wp_p2r_finding_2_a_record_source_is_gated_by_a_host_authorization() {
    let fixture = Fixture::phase2();
    let tree = fixture.json(PANEL);
    let mut save_only = form(&tree);
    save_only["submit"]
        .as_object_mut()
        .unwrap()
        .remove("thenAction");
    fixture.write_json(
        PANEL,
        &json!({
            "protocol": 1,
            "data": {
                "inspection": {
                    "record": { "collection": "inspections", "id": { "bind": "slot.jobId" } }
                }
            },
            "root": { "type": "stack", "children": [save_only] }
        }),
    );
    // Tenant A keeps its grants but not the collection; tenant D is granted the collection.
    fixture.edit_json("eachform.local.json", |config| {
        for installation in config["installations"].as_array_mut().unwrap() {
            if installation["tenantId"] == "tenant-a" {
                installation.as_object_mut().unwrap().remove("collections");
            }
        }
    });
    fixture.refresh_digests();
    let server = Server::start(fixture).await;
    let context = json!({ "jobId": "someone-elses-job" });
    let served = panels(&server, "tenant-a", &context).await;
    assert!(
        served.is_empty(),
        "{} panel(s) read and save `someone-elses-job` without a collection grant",
        served.len()
    );
    let granted = panels(&server, "tenant-d", &context).await;
    assert_eq!(
        granted.len(),
        1,
        "a granted record-only panel is the host's to authorize"
    );
    assert_eq!(
        granted[0]["collections"]
            .as_object()
            .unwrap()
            .keys()
            .collect::<Vec<_>>(),
        ["inspections"],
        "a resolution carries only granted collections"
    );
    server.stop().await;
}

#[tokio::test]
async fn collections_are_granted_per_installation_and_absent_means_none() {
    let fixture = Fixture::phase2();
    fixture.edit_json("eachform.local.json", |config| {
        for installation in config["installations"].as_array_mut().unwrap() {
            installation.as_object_mut().unwrap().remove("collections");
        }
    });
    let server = Server::start(fixture).await;
    // Every permission granted, no collection: the record panel is withheld.
    assert!(
        panels(&server, "tenant-a", &json!({ "jobId": "job_123" }))
            .await
            .is_empty()
    );
    server.stop().await;
}
