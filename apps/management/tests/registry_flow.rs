//! The Phase 3 happy path through the machine API: contract → draft → build → approve →
//! install → signed snapshot → runtime sync and ack.

mod support;

use app::actions::snapshots;
use app::models::{AuditEvent, DeploymentSnapshot, Installation};
use laravel::storage;
use laravel::testing::prelude::*;
use support::*;

#[laravel::test]
async fn an_installed_artifact_reaches_the_runtime_as_a_signed_snapshot(app: Application) -> laravel::Result<()> {
    let _disk = storage::fake("s3")?;
    let fx = fixture().await;
    let (contract, run, artifact) = approved_artifact(&app, &fx, "1.1.0").await;

    let activation = DeploymentSnapshot::query().first().await?.or_abort(500)?;
    assert_eq!(
        activation.generation, 1,
        "activating the contract publishes an empty generation"
    );
    assert_eq!(activation.payload["installations"], json!([]));

    install(&app, &fx, "tenant-a", &artifact)
        .await
        .assert_ok()
        .assert_json(json!({ "tenant": "tenant-a", "feature": FEATURE, "artifact": artifact, "state": "enabled" }));
    assert!(
        snapshots::deliver(fx.environment.id).await?.is_none(),
        "the queued job already delivered the outbox; a duplicate delivery publishes nothing"
    );

    let latest = app
        .get("/api/v1/runtime/snapshots/latest")
        .token(&fx.runtime_token)
        .await;
    latest.assert_ok().assert_header_present("etag");
    let (verified_snapshot, verified_index) = verify_sync(latest.text().as_bytes());
    assert_eq!(verified_snapshot.payload.generation, 2);
    assert!(verified_index.payload.has_guard("tenant-a", "job.beforeComplete"));
    assert!(!verified_index.payload.has_guard("tenant-b", "job.beforeComplete"));
    let body = latest.json();
    let snapshot = &body["snapshot"]["payload"];
    assert_eq!(body["snapshot"]["payloadType"], "eachform/installation-snapshot");
    assert_eq!(snapshot["generation"], 2);
    for time in ["issuedAt", "notAfter"] {
        let text = snapshot[time].as_str().unwrap_or_default();
        assert!(
            text.len() == 20 && text.ends_with('Z'),
            "{time} is RFC 3339 UTC to the second: {text}"
        );
    }
    let issued: laravel::time::Timestamp = snapshot["issuedAt"].as_str().unwrap_or_default().parse()?;
    let expires: laravel::time::Timestamp = snapshot["notAfter"].as_str().unwrap_or_default().parse()?;
    assert_eq!(expires.as_second() - issued.as_second(), fx.environment.lease_seconds);
    assert_eq!(
        snapshot["environment"],
        json!({ "id": fx.environment.id.to_string(), "name": "development" })
    );
    assert_eq!(snapshot["app"], "fieldservice");
    assert_eq!(snapshot["contract"]["digest"], contract);
    assert_eq!(snapshot["artifacts"], json!([artifact]));
    assert_eq!(snapshot["installations"][0]["tenant"], "tenant-a");
    assert_eq!(snapshot["installations"][0]["grants"], json!(["jobs.read"]));
    assert_eq!(
        body["index"]["payload"]["tenants"],
        // The UI slots too (ADR-0031): a host skips its region read for a tenant without one.
        json!({ "tenant-a": { "hooks": ["job.beforeComplete"], "slots": ["job.details.sidebar"] } })
    );
    assert_eq!(body["index"]["payload"]["snapshot"], digest(&canonical(snapshot)));

    let envelope = app
        .get(format!("/api/v1/runtime/artifacts/{artifact}"))
        .token(&fx.runtime_token)
        .await;
    envelope.assert_ok();
    assert_eq!(verify_artifact(&envelope.json()).object_digest.as_str(), artifact);
    assert_eq!(digest(&canonical(&envelope.json()["payload"])), artifact);
    assert_eq!(envelope.json()["payload"]["build"]["buildRunId"], run.to_string());

    let ui = canonical(&serde_json::from_str(UI_PANEL)?);
    let blob = app
        .get(format!("/api/v1/runtime/blobs/{}", digest(&ui)))
        .token(&fx.runtime_token)
        .await;
    blob.assert_ok()
        .assert_header("content-type", "application/octet-stream");
    assert_eq!(blob.text().into_bytes(), ui);

    let generation = DeploymentSnapshot::query()
        .order_by(DeploymentSnapshot::generation.desc())
        .first()
        .await?
        .or_abort(500)?;
    app.post("/api/v1/runtime/ack")
        .token(&fx.runtime_token)
        .json(json!({
            "protocol": 1,
            "instanceId": "runtime-1",
            "runtimeVersion": "0.1.0",
            "state": "active",
            "activeGeneration": 2,
            "activeSnapshot": generation.snapshot_digest,
            "observedAt": "2026-12-03T10:00:00Z"
        }))
        .await
        .assert_no_content();

    let installation = Installation::query().first().await?.or_abort(500)?;
    assert_eq!(installation.observed_generation, Some(2));
    assert_eq!(
        installation.observed_artifact_digest.as_deref(),
        Some(artifact.as_str())
    );
    app.assert_database_has(
        "runtime_instances",
        json!({ "instance_id": "runtime-1", "state": "active", "active_generation": 2 }),
    )
    .await;

    assert_eq!(verify_all_generations().await, 2);

    for action in [
        "contract.registered",
        "contract.activated",
        "draft.pushed",
        "build.queued",
        "build.leased",
        "build.succeeded",
        "artifact.approved",
        "installation.created",
        "snapshot.published",
        "runtime.acknowledged",
    ] {
        assert!(
            AuditEvent::query()
                .filter(AuditEvent::action.eq(action))
                .exists()
                .await?,
            "missing audit event {action}"
        );
    }

    Ok(())
}
