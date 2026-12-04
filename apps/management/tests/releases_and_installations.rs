//! Approval is bound to the exact artifact digest; installation checks; disable and rollback
//! publish new generations; everything is audited.

mod support;

use app::models::{Artifact, AuditEvent, DeploymentSnapshot, DesiredState, Installation, OutboxMessage};
use laravel::db;
use laravel::storage;
use laravel::testing::prelude::*;
use support::*;

async fn latest_snapshot() -> laravel::Result<DeploymentSnapshot> {
    DeploymentSnapshot::query()
        .order_by(DeploymentSnapshot::generation.desc())
        .first()
        .await?
        .or_abort(500)
}

#[laravel::test]
async fn approval_is_bound_to_the_builds_digest(app: Application) -> laravel::Result<()> {
    let _disk = storage::fake("s3")?;
    let fx = fixture().await;
    let contract = activate_contract(&app, &fx).await;
    let (run, artifact) = build_artifact(&app, &fx, &contract, "1.1.0").await;
    let url = format!("/api/v1/builds/{run}/approve");

    app.post(&url)
        .token(&fx.publisher_token)
        .json(json!({ "artifactDigest": digest(b"something else") }))
        .await
        .assert_status(409);
    app.post(&url)
        .token(&fx.publisher_token)
        .json(json!({ "artifactDigest": "latest" }))
        .await
        .assert_unprocessable();
    assert!(!Artifact::query().first().await?.or_abort(500)?.is_approved());

    let envelope = approve(&app, &fx, run, &artifact).await;
    assert_eq!(envelope["payloadType"], "eachform/artifact");
    assert_eq!(digest(&canonical(&envelope["payload"])), artifact);
    assert_eq!(envelope["signature"]["keyId"], "test-online");
    assert_eq!(
        approve(&app, &fx, run, &artifact).await,
        envelope,
        "approving again returns the same envelope"
    );
    assert_eq!(
        AuditEvent::query()
            .filter(AuditEvent::action.eq("artifact.approved"))
            .count()
            .await?,
        1
    );

    Ok(())
}

#[laravel::test]
async fn an_unapproved_artifact_cannot_be_installed(app: Application) -> laravel::Result<()> {
    let _disk = storage::fake("s3")?;
    let fx = fixture().await;
    let contract = activate_contract(&app, &fx).await;
    let (_, artifact) = build_artifact(&app, &fx, &contract, "1.1.0").await;

    install(&app, &fx, "tenant-a", &artifact).await.assert_status(409);
    install(&app, &fx, "tenant-a", &digest(b"no such artifact"))
        .await
        .assert_unprocessable();
    assert_eq!(Installation::query().count().await?, 0);

    Ok(())
}

#[laravel::test]
async fn installations_are_checked_against_the_manifest_and_mapping(app: Application) -> laravel::Result<()> {
    let _disk = storage::fake("s3")?;
    let fx = fixture().await;
    let (_, _, artifact) = approved_artifact(&app, &fx, "1.1.0").await;
    let put = |tenant: &str, body: serde_json::Value| {
        app.put(fx.installation_url(tenant, ""))
            .token(&fx.publisher_token)
            .json(body)
    };

    put(
        "tenant-a",
        json!({ "artifactDigest": artifact, "grants": ["jobs.read", "billing.write"], "collections": [] }),
    )
    .await
    .assert_unprocessable();
    put(
        "tenant-a",
        json!({ "artifactDigest": artifact, "grants": [], "collections": ["payments"] }),
    )
    .await
    .assert_unprocessable();
    put(
        "tenant-z",
        json!({ "artifactDigest": artifact, "grants": [], "collections": [] }),
    )
    .await
    .assert_unprocessable();
    put(
        "tenant-a",
        json!({ "artifactDigest": artifact, "grants": [], "collections": [], "tenantId": "tenant-b" }),
    )
    .await
    .assert_unprocessable();
    put("tenant-a", json!({ "artifactDigest": artifact, "grants": ["jobs.read", "inspections.write"], "collections": ["inspections"] }))
        .await
        .assert_ok()
        .assert_json(json!({ "grants": ["inspections.write", "jobs.read"], "collections": ["inspections"] }));

    Ok(())
}

#[laravel::test]
async fn an_artifact_must_fit_the_active_contract(app: Application) -> laravel::Result<()> {
    let _disk = storage::fake("s3")?;
    let fx = fixture().await;
    let (_, _, artifact) = approved_artifact(&app, &fx, "1.1.0").await;

    let mut narrower = contract_bundle(&fx);
    narrower["hooks"] = json!({});
    let registered = app
        .post(fx.env_url("/contracts"))
        .token(&fx.engineer_token)
        .json(narrower)
        .await;
    registered.assert_created();
    let digest = registered.json()["digest"].as_str().or_abort(500)?.to_owned();
    app.post(fx.env_url(&format!("/contracts/{digest}/activate")))
        .token(&fx.publisher_token)
        .await
        .assert_no_content();

    install(&app, &fx, "tenant-a", &artifact).await.assert_status(409);

    Ok(())
}

#[laravel::test]
async fn disabling_publishes_a_generation_without_the_installation(app: Application) -> laravel::Result<()> {
    let _disk = storage::fake("s3")?;
    let fx = fixture().await;
    let (_, _, artifact) = approved_artifact(&app, &fx, "1.1.0").await;
    install(&app, &fx, "tenant-a", &artifact).await.assert_ok();
    let installed = latest_snapshot().await?;

    let url = fx.installation_url("tenant-a", "/disable");
    app.post(&url)
        .token(&fx.publisher_token)
        .json(json!({ "reason": "" }))
        .await
        .assert_unprocessable();
    app.post(&url)
        .token(&fx.publisher_token)
        .json(json!({ "reason": "Customer asked to pause" }))
        .await
        .assert_ok()
        .assert_json(json!({ "state": "disabled" }));

    let disabled = latest_snapshot().await?;
    assert_eq!(disabled.generation, installed.generation + 1);
    assert_eq!(disabled.payload["installations"], json!([]));
    assert_eq!(disabled.payload["artifacts"], json!([]));
    app.assert_database_has(
        "audit_events",
        json!({ "action": "installation.disabled", "reason": "Customer asked to pause" }),
    )
    .await;

    app.post(&url)
        .token(&fx.publisher_token)
        .json(json!({ "reason": "again" }))
        .await
        .assert_ok();
    assert_eq!(
        latest_snapshot().await?.generation,
        disabled.generation,
        "disabling twice changes nothing"
    );

    assert!(verify_all_generations().await >= 3, "every generation verifies");

    Ok(())
}

#[laravel::test]
async fn rollback_is_a_new_generation_with_the_previous_artifact(app: Application) -> laravel::Result<()> {
    let _disk = storage::fake("s3")?;
    let fx = fixture().await;
    let (contract, _, first) = approved_artifact(&app, &fx, "1.1.0").await;
    let (run, second) = build_artifact(&app, &fx, &contract, "1.2.0").await;
    approve(&app, &fx, run, &second).await;

    let rollback = fx.installation_url("tenant-a", "/rollback");
    install(&app, &fx, "tenant-a", &first).await.assert_ok();
    app.post(&rollback)
        .token(&fx.publisher_token)
        .json(json!({ "reason": "nothing to roll back to" }))
        .await
        .assert_status(409);

    install(&app, &fx, "tenant-a", &second)
        .await
        .assert_ok()
        .assert_json(json!({ "previousArtifact": first }));
    let upgraded = latest_snapshot().await?;
    assert_eq!(upgraded.payload["installations"][0]["artifact"], second);

    app.post(&rollback)
        .token(&fx.publisher_token)
        .json(json!({ "reason": "1.2.0 rejects valid jobs" }))
        .await
        .assert_ok()
        .assert_json(json!({ "artifact": first, "previousArtifact": second, "state": "enabled" }));

    let rolled_back = latest_snapshot().await?;
    assert_eq!(rolled_back.generation, upgraded.generation + 1);
    assert_eq!(rolled_back.payload["installations"][0]["artifact"], first);
    app.assert_database_has(
        "audit_events",
        json!({ "action": "installation.rolled_back", "reason": "1.2.0 rejects valid jobs" }),
    )
    .await;

    assert!(verify_all_generations().await >= 4, "every generation verifies");

    Ok(())
}

/// P3X-12: rollback keeps the desired state. A feature disabled during an incident does not come
/// back on because someone rolls it back.
#[laravel::test]
async fn rollback_keeps_a_disabled_installation_disabled(app: Application) -> laravel::Result<()> {
    let _disk = storage::fake("s3")?;
    let fx = fixture().await;
    let (contract, _, first) = approved_artifact(&app, &fx, "1.1.0").await;
    let (run, second) = build_artifact(&app, &fx, &contract, "1.2.0").await;
    approve(&app, &fx, run, &second).await;
    install(&app, &fx, "tenant-a", &first).await.assert_ok();
    install(&app, &fx, "tenant-a", &second).await.assert_ok();

    app.post(fx.installation_url("tenant-a", "/disable"))
        .token(&fx.publisher_token)
        .json(json!({ "reason": "incident" }))
        .await
        .assert_ok();
    app.post(fx.installation_url("tenant-a", "/rollback"))
        .token(&fx.publisher_token)
        .json(json!({ "reason": "1.2.0 is the suspect" }))
        .await
        .assert_ok()
        .assert_json(json!({ "artifact": first, "previousArtifact": second, "state": "disabled" }));

    let rolled_back = latest_snapshot().await?;
    assert_eq!(rolled_back.payload["installations"], json!([]));
    Ok(())
}

#[laravel::test]
async fn every_desired_state_change_writes_an_outbox_message_in_its_transaction(
    app: Application,
) -> laravel::Result<()> {
    let _disk = storage::fake("s3")?;
    let fx = fixture().await;
    let (_, _, artifact) = approved_artifact(&app, &fx, "1.1.0").await;
    let before = OutboxMessage::query().count().await?;

    install(&app, &fx, "tenant-a", &artifact).await.assert_ok();
    install(&app, &fx, "tenant-a", &artifact).await.assert_ok();
    install(&app, &fx, "tenant-b", &artifact).await.assert_ok();

    assert_eq!(
        OutboxMessage::query().count().await? - before,
        2,
        "an unchanged PUT is not a change"
    );
    assert_eq!(
        OutboxMessage::query()
            .filter(OutboxMessage::delivered_at.is_null())
            .count()
            .await?,
        0
    );
    let installations = Installation::query().get().await?;
    assert!(installations.iter().all(|i| i.desired_state == DesiredState::Enabled));
    assert_eq!(
        latest_snapshot().await?.payload["installations"]
            .as_array()
            .map(Vec::len),
        Some(2)
    );

    Ok(())
}

#[laravel::test]
async fn an_artifact_cannot_change_once_built_or_approved(app: Application) -> laravel::Result<()> {
    let _disk = storage::fake("s3")?;
    let fx = fixture().await;
    approved_artifact(&app, &fx, "1.1.0").await;

    macro_rules! assert_refused {
        ($sql:literal) => {{
            let result = db::transaction(async |_| db::query!($sql).statement().await).await;
            let error = result.err().or_abort(500)?;
            assert!(db::is_check_violation(&error), "{}: {error}", $sql);
        }};
    }
    assert_refused!("UPDATE artifacts SET descriptor = '{{}}'::jsonb");
    assert_refused!("UPDATE artifacts SET digest = 'sha256:00'");
    assert_refused!("UPDATE artifacts SET approved_at = NULL, envelope_digest = NULL");
    assert_refused!("UPDATE artifact_files SET digest = 'sha256:00'");

    Ok(())
}

/// ADR-0017: record-operation grants are set per installation and collection by the publisher,
/// stored, and signed into the snapshot exactly; without them the snapshot carries no member
/// (byte-identical to a snapshot signed before the member existed), which grants nothing.
#[laravel::test]
async fn collection_operations_are_granted_explicitly_and_signed_into_the_snapshot(
    app: Application,
) -> laravel::Result<()> {
    let _disk = storage::fake("s3")?;
    let fx = fixture().await;
    let (contract, _, first) = approved_artifact(&app, &fx, "1.1.0").await;
    let put = |body: serde_json::Value| {
        app.put(fx.installation_url("tenant-a", ""))
            .token(&fx.publisher_token)
            .json(body)
    };
    let body = |operations: serde_json::Value| {
        json!({
            "artifactDigest": first,
            "grants": ["jobs.read"],
            "collections": ["inspections"],
            "collectionOperations": operations,
        })
    };

    // Without operations: none, and the signed installation has no `collectionOperations`.
    install(&app, &fx, "tenant-a", &first)
        .await
        .assert_ok()
        .assert_json(json!({ "collectionOperations": {} }));
    let without = latest_snapshot().await?;
    assert!(
        without.payload["installations"][0]
            .get("collectionOperations")
            .is_none()
    );

    // Refused: an operation on a collection that is not granted, an unknown operation, a
    // repeated one (the request schema), and an engineer (no install right).
    put(json!({
        "artifactDigest": first, "grants": [], "collections": [],
        "collectionOperations": { "inspections": ["read"] }
    }))
    .await
    .assert_unprocessable();
    put(body(json!({ "inspections": ["delete"] })))
        .await
        .assert_unprocessable();
    put(body(json!({ "inspections": ["read", "read"] })))
        .await
        .assert_unprocessable();
    app.put(fx.installation_url("tenant-a", ""))
        .token(&fx.engineer_token)
        .json(body(json!({ "inspections": ["read"] })))
        .await
        .assert_forbidden();
    assert_eq!(latest_snapshot().await?.generation, without.generation);

    // Granted: stored, shown sorted, signed sorted, a new generation (`transition` included,
    // ADR-0018).
    put(body(
        json!({ "inspections": ["update", "transition", "read", "list", "create"] }),
    ))
    .await
    .assert_ok()
    .assert_json(
        json!({ "collectionOperations": { "inspections": ["create", "list", "read", "transition", "update"] } }),
    );
    let granted = latest_snapshot().await?;
    assert_eq!(granted.generation, without.generation + 1);
    assert_eq!(
        granted.payload["installations"][0]["collectionOperations"],
        json!({ "inspections": ["create", "list", "read", "transition", "update"] })
    );
    app.assert_database_has("audit_events", json!({ "action": "installation.updated" }))
        .await;

    // Narrowed to read and list: the next generation carries exactly that.
    put(body(json!({ "inspections": ["list", "read"] }))).await.assert_ok();
    let narrowed = latest_snapshot().await?;
    assert_eq!(narrowed.generation, granted.generation + 1);
    assert_eq!(
        narrowed.payload["installations"][0]["collectionOperations"],
        json!({ "inspections": ["list", "read"] })
    );

    // A later install that drops the collection drops its operations; a rollback keeps only
    // operations on collections the previous artifact declares.
    let (run, second) = build_artifact(&app, &fx, &contract, "1.2.0").await;
    approve(&app, &fx, run, &second).await;
    put(json!({
        "artifactDigest": second, "grants": ["jobs.read"], "collections": ["inspections"],
        "collectionOperations": { "inspections": ["read"] }
    }))
    .await
    .assert_ok();
    app.post(fx.installation_url("tenant-a", "/rollback"))
        .token(&fx.publisher_token)
        .json(json!({ "reason": "back to 1.1.0" }))
        .await
        .assert_ok()
        .assert_json(json!({ "artifact": first, "collectionOperations": { "inspections": ["read"] } }));
    put(json!({ "artifactDigest": first, "grants": [], "collections": [] }))
        .await
        .assert_ok()
        .assert_json(json!({ "collections": [], "collectionOperations": {} }));
    let dropped = latest_snapshot().await?;
    assert!(
        dropped.payload["installations"][0]
            .get("collectionOperations")
            .is_none()
    );

    assert!(verify_all_generations().await >= 6, "every generation verifies");
    Ok(())
}
