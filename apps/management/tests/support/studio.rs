//! Studio publishing helpers (ADR-0020): delegated sessions, revisions with their own storage
//! layout, and provider offers.

use std::sync::atomic::{AtomicU32, Ordering};

use app::actions::access::{Member, Trace};
use app::actions::{credentials, studio};
use laravel::str::Uuid;
use laravel::testing::prelude::*;
use serde_json::Value;

use super::{Built, Fixture, canonical, complete, digest, lease, push_draft, queue_build};

static NONCE: AtomicU32 = AtomicU32::new(0);

/// A Studio broker for the fixture's environment, with `tenants` opted in.
pub async fn broker(fx: &Fixture, tenants: &[&str]) -> String {
    let owner = Member::of(&fx.owner, fx.organization.id).await.unwrap();
    let issued = credentials::issue_studio_broker(&owner, &Trace::new(), &fx.environment, "studio")
        .await
        .unwrap();
    for tenant in tenants {
        studio::set_eligibility(
            &owner,
            &Trace::new(),
            &fx.application.slug,
            &fx.environment.name,
            tenant,
            true,
        )
        .await
        .unwrap();
    }
    issued.token
}

/// A fresh one-time Studio session for an admin of `tenant` (each request consumes one).
pub async fn session(app: &Application, broker: &str, tenant: &str) -> String {
    let nonce = format!("studio-test-nonce-{:08}", NONCE.fetch_add(1, Ordering::Relaxed));
    let response = app
        .post("/api/v1/studio/sessions")
        .token(broker)
        .json(json!({
            "tenantExternalId": tenant,
            "actorId": format!("{tenant}-admin"),
            "role": "admin",
            "audience": "studio",
            "nonce": nonce,
        }))
        .await;
    response.assert_created();
    response.json()["token"].as_str().unwrap().to_owned()
}

/// The example feature at `version` with its collection at `storage_version` (a newer storage
/// layout that older revisions cannot keep).
pub fn built_with_storage(version: &str, storage_version: u64) -> Built {
    let mut built = Built::new(version, "succeeded");
    let mut storage: Value = serde_json::from_str(super::STORAGE).unwrap();
    storage["collections"]["inspections"]["version"] = json!(storage_version);
    let storage = canonical(&storage);
    let mut manifest: Value = serde_json::from_slice(&built.files[0].1).unwrap();
    manifest["storage"]["digest"] = json!(digest(&storage));
    built.files[0].1 = canonical(&manifest);
    built.files[3].1 = storage;
    built
}

/// Pushes, builds (as the worker, producing `built`) and returns `(build run, artifact digest)`.
pub async fn build(app: &Application, fx: &Fixture, contract: &str, version: &str, built: &Built) -> (Uuid, String) {
    let (revision, source) = push_draft(app, fx, version).await;
    let run = queue_build(app, fx, revision).await;
    let lease = lease(app, fx).await;
    let token = lease["leaseToken"].as_str().unwrap().to_owned();
    built.upload(app, fx, run, &token).await;
    let descriptor = built.descriptor(fx, version, run, &source, contract);
    let artifact = digest(&canonical(&descriptor));
    complete(
        app,
        fx,
        run,
        json!({ "leaseToken": token, "outcome": "succeeded", "descriptor": descriptor, "report": built.report_ref() }),
    )
    .await
    .assert_no_content();
    (run, artifact)
}

/// Synthetic preview data for the example feature: one inspection draft and two samples.
pub fn fixtures() -> Value {
    json!({
        "fixtures": 1,
        "feature": super::FEATURE,
        "pageContext": { "jobId": "job-1" },
        "resources": {},
        "records": {
            "inspections": [{
                "id": "job-1",
                "version": 1,
                "createdAt": "2026-12-01T09:00:00.000Z",
                "updatedAt": "2026-12-01T09:00:00.000Z",
                "updatedBy": "sample-technician",
                "body": { "panelsSecured": true, "wiringChecked": false, "labelsApplied": false }
            }]
        },
        "samples": [
            { "id": "supervisor", "label": "Supervisor", "roles": ["supervisor"] },
            { "id": "other-organization", "label": "Someone in another organization", "roles": ["supervisor"], "otherOrganization": true }
        ]
    })
}

/// Offers a built revision to the environment's Studio tenants; returns the offer id.
pub async fn offer(app: &Application, fx: &Fixture, run: Uuid, artifact: &str) -> String {
    let response = app
        .post(fx.env_url("/studio-offers"))
        .token(&fx.engineer_token)
        .json(json!({ "buildId": run, "artifactDigest": artifact, "fixtures": fixtures() }))
        .await;
    response.assert_created();
    response.json()["id"].as_str().unwrap().to_owned()
}
