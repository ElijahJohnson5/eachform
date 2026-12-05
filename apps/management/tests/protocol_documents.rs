//! Everything the machine API emits decodes as its canonical protocol document, through the same
//! four stages (limits, parse, schema, semantic) clients run.

#![allow(clippy::panic)]

mod support;

use eachform_protocol::signature::{RuntimeSyncResponse, SignedEnvelope};
use eachform_protocol::{
    BuildCreated, BuildHeartbeatResponse, BuildLease, BuildState, BuildStatus, ContractRegistration, DesiredState,
    DraftCreated, InstallationState, WireDocument,
};
use laravel::storage;
use laravel::testing::{TestResponse, prelude::*};
use support::*;

fn decoded<T: WireDocument>(response: &TestResponse) -> T {
    eachform_protocol::decode(response.text().as_bytes()).unwrap_or_else(|error| {
        panic!(
            "not a valid {} document: {error}\n{}",
            T::DOCUMENT.name(),
            response.text()
        )
    })
}

#[laravel::test]
async fn every_response_body_is_a_valid_protocol_document(app: Application) -> laravel::Result<()> {
    let _disk = storage::fake("s3")?;
    let fx = fixture().await;

    let registered = app
        .post(fx.env_url("/contracts"))
        .token(&fx.engineer_token)
        .json(contract_bundle(&fx))
        .await;
    registered.assert_created();
    let registration: ContractRegistration = decoded(&registered);
    app.post(fx.env_url(&format!("/contracts/{}/activate", registration.digest)))
        .token(&fx.publisher_token)
        .await
        .assert_no_content();

    push_suite(&app, &fx, &provider_suite()).await;
    let pushed = app
        .post(fx.feature_url("/drafts"))
        .token(&fx.engineer_token)
        .json(source_bundle("1.1.0"))
        .await;
    pushed.assert_created();
    let draft: DraftCreated = decoded(&pushed);
    assert_eq!(draft.revision, 1);

    let queued = app
        .post(fx.feature_url("/drafts/1/builds"))
        .token(&fx.engineer_token)
        .json(json!({ "environment": fx.environment.name }))
        .await;
    queued.assert_created();
    let created: BuildCreated = decoded(&queued);
    assert_eq!(created.state, BuildState::Queued);
    let run = &created.build_run_id;

    let leased = app
        .post("/api/v1/build-worker/lease")
        .token(&fx.worker_token)
        .json(json!({ "workerId": "worker-1" }))
        .await;
    leased.assert_ok();
    let lease: BuildLease = decoded(&leased);
    assert_eq!(&lease.build_run_id, run);
    assert_eq!(lease.suites.len(), 1, "the lease carries the provider suite");
    assert_eq!(
        eachform_protocol::digest_json(&lease.source)?.as_str(),
        draft.source_digest,
        "the leased source is the pushed draft"
    );

    let heartbeat = app
        .post(format!("/api/v1/build-worker/builds/{run}/heartbeat"))
        .token(&fx.worker_token)
        .json(json!({ "leaseToken": lease.lease_token }))
        .await;
    heartbeat.assert_ok();
    let _: BuildHeartbeatResponse = decoded(&heartbeat);

    let run_id = run.parse()?;
    let built = Built::new("1.1.0", "succeeded").passing(&serde_json::to_value(&lease)?);
    built.upload(&app, &fx, run_id, &lease.lease_token).await;
    let descriptor = built.descriptor(&fx, "1.1.0", run_id, &draft.source_digest, &registration.digest);
    let artifact = digest(&canonical(&descriptor));
    complete(
        &app,
        &fx,
        run_id,
        json!({ "leaseToken": lease.lease_token, "outcome": "succeeded", "descriptor": descriptor, "report": built.report_ref() }),
    )
    .await
    .assert_no_content();

    let status = app.get(format!("/api/v1/builds/{run}")).token(&fx.engineer_token).await;
    status.assert_ok();
    let status: BuildStatus = decoded(&status);
    assert_eq!(status.state, BuildState::Succeeded);
    assert_eq!(status.artifact_digest, Some(Some(artifact.clone())));

    let approved = app
        .post(format!("/api/v1/builds/{run}/approve"))
        .token(&fx.publisher_token)
        .json(json!({ "artifactDigest": artifact }))
        .await;
    approved.assert_ok();
    let _: SignedEnvelope = decoded(&approved);

    let installed = install(&app, &fx, "tenant-a", &artifact).await;
    installed.assert_ok();
    let installation: InstallationState = decoded(&installed);
    assert_eq!(installation.state, DesiredState::Enabled);

    let disabled = app
        .post(fx.installation_url("tenant-a", "/disable"))
        .token(&fx.publisher_token)
        .json(json!({ "reason": "paused" }))
        .await;
    disabled.assert_ok();
    let disabled: InstallationState = decoded(&disabled);
    assert_eq!(disabled.state, DesiredState::Disabled);

    let latest = app
        .get("/api/v1/runtime/snapshots/latest")
        .token(&fx.runtime_token)
        .await;
    latest.assert_ok();
    let _: RuntimeSyncResponse = decoded(&latest);
    verify_sync(latest.text().as_bytes());

    let envelope = app
        .get(format!("/api/v1/runtime/artifacts/{artifact}"))
        .token(&fx.runtime_token)
        .await;
    envelope.assert_ok();
    let _: SignedEnvelope = decoded(&envelope);

    Ok(())
}

#[laravel::test]
async fn request_bodies_are_checked_as_protocol_documents(app: Application) -> laravel::Result<()> {
    let _disk = storage::fake("s3")?;
    let fx = fixture().await;
    let (_, _, artifact) = approved_artifact(&app, &fx, "1.1.0").await;

    // `collections` is required by `installation-request`.
    app.put(fx.installation_url("tenant-a", ""))
        .token(&fx.publisher_token)
        .json(json!({ "artifactDigest": artifact, "grants": ["jobs.read"] }))
        .await
        .assert_unprocessable();
    app.post("/api/v1/build-worker/lease")
        .token(&fx.worker_token)
        .json(json!({ "workerId": "worker 1" }))
        .await
        .assert_unprocessable();
    app.post("/api/v1/runtime/ack")
        .token(&fx.runtime_token)
        .json(json!({
            "protocol": 1,
            "instanceId": "runtime-1",
            "runtimeVersion": "0.1.0",
            "state": "active",
            "observedAt": "2026-12-03T10:00:00Z"
        }))
        .await
        .assert_unprocessable(); // active needs activeGeneration and activeSnapshot

    Ok(())
}
