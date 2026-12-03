//! The snapshot publisher: monotonic generations, no-op detection, reissue before the lease
//! ends, durable outbox delivery, and the runtime sync endpoints (ETag, retention, ack).

mod support;

use app::actions::snapshots;
use app::jobs::PublishSnapshot;
use app::models::{DeploymentSnapshot, OutboxMessage, PublishReason, RuntimeInstance};
use laravel::db;
use laravel::storage;
use laravel::testing::prelude::*;
use support::*;

async fn generations() -> laravel::Result<Vec<i64>> {
    DeploymentSnapshot::query()
        .order_by(DeploymentSnapshot::generation.asc())
        .pluck(DeploymentSnapshot::generation)
        .await
}

#[laravel::test]
async fn unchanged_content_publishes_nothing_until_half_the_lease(app: Application) -> laravel::Result<()> {
    let _disk = storage::fake("s3")?;
    let fx = fixture().await;
    activate_contract(&app, &fx).await;
    assert_eq!(generations().await?, [1]);

    assert!(
        snapshots::publish(fx.environment.id, PublishReason::Change)
            .await?
            .is_none()
    );
    assert!(snapshots::reissue_due().await?.is_empty());

    app.travel(29.minutes());
    assert!(snapshots::reissue_due().await?.is_empty());

    app.travel(31.minutes());
    let reissued = snapshots::reissue_due().await?;
    assert_eq!(reissued.len(), 1);
    assert_eq!(reissued[0].generation, 2);
    assert_eq!(reissued[0].reason, PublishReason::Reissue);
    let first = DeploymentSnapshot::query()
        .filter(DeploymentSnapshot::generation.eq(1))
        .first()
        .await?
        .or_abort(500)?;
    assert_eq!(reissued[0].content_digest, first.content_digest);
    assert_ne!(
        reissued[0].snapshot_digest, first.snapshot_digest,
        "a reissue is a new signed generation"
    );
    assert!(reissued[0].not_after > first.not_after);
    assert!(
        snapshots::reissue_due().await?.is_empty(),
        "reissuing twice in a row is a no-op"
    );

    assert_eq!(verify_all_generations().await, 2);

    Ok(())
}

#[laravel::test]
async fn the_reissue_command_renews_due_environments(app: Application) -> laravel::Result<()> {
    let _disk = storage::fake("s3")?;
    let fx = fixture().await;
    activate_contract(&app, &fx).await;

    app.travel(45.minutes());
    app.command("snapshots:reissue")
        .await
        .assert_successful()
        .assert_output_contains("generation 2");
    assert_eq!(generations().await?, [1, 2]);

    Ok(())
}

#[laravel::test]
async fn generations_strictly_increase_under_concurrent_publishes(app: Application) -> laravel::Result<()> {
    let _disk = storage::fake("s3")?;
    let fx = fixture().await;
    activate_contract(&app, &fx).await;
    app.travel(40.minutes());

    let id = fx.environment.id;
    let (a, b, c) = tokio::join!(
        snapshots::publish(id, PublishReason::Reissue),
        snapshots::publish(id, PublishReason::Reissue),
        snapshots::publish(id, PublishReason::Reissue),
    );
    let published = [a?, b?, c?].into_iter().flatten().count();
    assert_eq!(published, 1, "the environment lock lets exactly one reissue through");
    assert_eq!(generations().await?, [1, 2]);

    let duplicate = db::transaction(async |_| {
        db::query!(
            "INSERT INTO deployment_snapshots (id, environment_id, generation, reason, snapshot_digest,
                snapshot_envelope_digest, index_envelope_digest, content_digest, contract_digest, payload,
                issued_at, not_after)
             SELECT gen_random_uuid(), environment_id, generation, reason, snapshot_digest,
                snapshot_envelope_digest, index_envelope_digest, content_digest, contract_digest, payload,
                issued_at, not_after
             FROM deployment_snapshots WHERE generation = 2"
        )
        .insert()
        .await
    })
    .await;
    assert!(
        db::is_unique_violation(&duplicate.err().or_abort(500)?),
        "UNIQUE (environment, generation) backs the lock"
    );

    Ok(())
}

#[laravel::test]
async fn outbox_delivery_is_idempotent(app: Application) -> laravel::Result<()> {
    let _disk = storage::fake("s3")?;
    let fx = fixture().await;
    activate_contract(&app, &fx).await;
    let id = fx.environment.id;

    assert!(snapshots::deliver(id).await?.is_none(), "nothing pending");
    app.job(PublishSnapshot { environment_id: id }).await.assert_succeeded();
    app.job(PublishSnapshot { environment_id: id }).await.assert_succeeded();
    assert_eq!(snapshots::deliver_pending().await?, 0);
    assert_eq!(generations().await?, [1]);
    let message = OutboxMessage::query().first().await?.or_abort(500)?;
    assert!(message.delivered_at.is_some());
    assert_eq!(message.attempts, 1);

    Ok(())
}

fn unsigned() -> Application {
    // The production queue: publishing happens in a worker, so a signing failure never fails the request...
    app::testing::configure_unsigned()
        .with_env("QUEUE_CONNECTION", "database")
        .create()
}

#[laravel::test(app = unsigned)]
async fn without_signing_keys_nothing_is_signed_and_the_outbox_waits(app: Application) -> laravel::Result<()> {
    let _disk = storage::fake("s3")?;
    let fx = fixture().await;

    let registered = app
        .post(fx.env_url("/contracts"))
        .token(&fx.engineer_token)
        .json(contract_bundle(&fx))
        .await;
    registered.assert_created();
    let contract = registered.json()["digest"].as_str().or_abort(500)?.to_owned();
    app.post(fx.env_url(&format!("/contracts/{contract}/activate")))
        .token(&fx.publisher_token)
        .await
        .assert_no_content();
    app.assert_database_count("jobs", 1).await;

    assert_eq!(DeploymentSnapshot::query().count().await?, 0);
    assert_eq!(
        OutboxMessage::query()
            .filter(OutboxMessage::delivered_at.is_null())
            .count()
            .await?,
        1
    );
    let error = snapshots::deliver(fx.environment.id).await.err().or_abort(500)?;
    assert_eq!(error.status(), StatusCode::SERVICE_UNAVAILABLE);
    app.get("/api/v1/runtime/snapshots/latest")
        .token(&fx.runtime_token)
        .await
        .assert_not_found();

    let (run, artifact) = build_artifact(&app, &fx, &contract, "1.1.0").await;
    app.post(format!("/api/v1/builds/{run}/approve"))
        .token(&fx.publisher_token)
        .json(json!({ "artifactDigest": artifact }))
        .await
        .assert_status(503);
    assert!(
        !app::models::Artifact::query()
            .first()
            .await?
            .or_abort(500)?
            .is_approved()
    );

    Ok(())
}

#[laravel::test]
async fn latest_supports_etags(app: Application) -> laravel::Result<()> {
    let _disk = storage::fake("s3")?;
    let fx = fixture().await;
    app.get("/api/v1/runtime/snapshots/latest")
        .token(&fx.runtime_token)
        .await
        .assert_not_found();
    activate_contract(&app, &fx).await;

    let first = app
        .get("/api/v1/runtime/snapshots/latest")
        .token(&fx.runtime_token)
        .await;
    first.assert_ok();
    let etag = first.header("etag").or_abort(500)?.to_owned();
    let snapshot = DeploymentSnapshot::query().first().await?.or_abort(500)?;
    assert_eq!(etag, format!("\"{}\"", snapshot.snapshot_envelope_digest));
    assert_eq!(
        digest(&canonical(&first.json()["snapshot"])),
        snapshot.snapshot_envelope_digest
    );

    app.get("/api/v1/runtime/snapshots/latest")
        .token(&fx.runtime_token)
        .header("if-none-match", &etag)
        .await
        .assert_status(304)
        .assert_header("etag", &etag);
    app.get("/api/v1/runtime/snapshots/latest")
        .token(&fx.runtime_token)
        .header("if-none-match", "\"sha256:stale\"")
        .await
        .assert_ok();

    verify_sync(first.text().as_bytes());

    Ok(())
}

#[laravel::test]
async fn runtimes_fetch_only_referenced_blobs_and_retained_artifacts(app: Application) -> laravel::Result<()> {
    let _disk = storage::fake("s3")?;
    let fx = fixture().await;
    let (contract, _, artifact) = approved_artifact(&app, &fx, "1.1.0").await;

    app.get(format!("/api/v1/runtime/artifacts/{artifact}"))
        .token(&fx.runtime_token)
        .await
        .assert_not_found();
    install(&app, &fx, "tenant-a", &artifact).await.assert_ok();
    app.get(format!("/api/v1/runtime/artifacts/{artifact}"))
        .token(&fx.runtime_token)
        .await
        .assert_ok();
    app.get(format!("/api/v1/runtime/blobs/{contract}"))
        .token(&fx.runtime_token)
        .await
        .assert_ok();

    let source = digest(&canonical(&source_bundle("1.1.0")));
    app.get(format!("/api/v1/runtime/blobs/{source}"))
        .token(&fx.runtime_token)
        .await
        .assert_not_found();
    app.get(format!("/api/v1/runtime/blobs/{}", digest(b"unknown")))
        .token(&fx.runtime_token)
        .await
        .assert_not_found();
    app.get("/api/v1/runtime/blobs/not-a-digest")
        .token(&fx.runtime_token)
        .await
        .assert_unprocessable();

    app.post(fx.installation_url("tenant-a", "/disable"))
        .token(&fx.publisher_token)
        .json(json!({ "reason": "retire" }))
        .await
        .assert_ok();
    for minutes in 1..=10 {
        app.travel((minutes * 31).minutes());
        snapshots::reissue_due().await?;
    }
    assert!(generations().await?.len() > 11);
    app.get(format!("/api/v1/runtime/artifacts/{artifact}"))
        .token(&fx.runtime_token)
        .await
        .assert_not_found();

    Ok(())
}

#[laravel::test]
async fn acks_record_runtime_state_and_reject_malformed_reports(app: Application) -> laravel::Result<()> {
    let _disk = storage::fake("s3")?;
    let fx = fixture().await;
    activate_contract(&app, &fx).await;
    let ack = |body: serde_json::Value| app.post("/api/v1/runtime/ack").token(&fx.runtime_token).json(body);
    let base = json!({
        "protocol": 1,
        "instanceId": "runtime-1",
        "runtimeVersion": "0.1.0",
        "state": "error",
        "lastError": { "code": "signature_invalid", "message": "bad signature", "generation": 3 },
        "killSwitch": { "digest": digest(b"policy"), "entries": 1 },
        "observedAt": "2026-12-03T10:00:00Z"
    });

    ack(base.clone()).await.assert_no_content();
    ack(base.clone()).await.assert_no_content();
    let instance = RuntimeInstance::query().first().await?.or_abort(500)?;
    assert_eq!(
        instance.last_error.as_ref().map(|e| e["code"].clone()),
        Some(json!("signature_invalid"))
    );
    assert_eq!(
        instance.kill_switch.as_ref().map(|k| k["entries"].clone()),
        Some(json!(1))
    );
    assert_eq!(RuntimeInstance::query().count().await?, 1);
    assert_eq!(
        app::models::AuditEvent::query()
            .filter(app::models::AuditEvent::action.eq("runtime.acknowledged"))
            .count()
            .await?,
        1,
        "an unchanged ack is a heartbeat, not a state change"
    );

    let mut extra = base.clone();
    extra["extra"] = json!(1);
    ack(extra).await.assert_unprocessable();
    let mut bad_state = base.clone();
    bad_state["state"] = json!("great");
    ack(bad_state).await.assert_unprocessable();
    let mut long_id = base.clone();
    long_id["instanceId"] = json!("x".repeat(200));
    ack(long_id).await.assert_unprocessable();

    Ok(())
}
