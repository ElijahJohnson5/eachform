//! Studio rollback (ADR-0020): a tenant admin restores an earlier revision of the tenant's own
//! installation as a new generation, unless that revision could not keep the records saved since.

#![allow(clippy::unwrap_used)]

mod support;

use app::models::{DeploymentSnapshot, Installation, PublicationKind, PublicationRequest};
use laravel::storage;
use laravel::testing::TestResponse;
use laravel::testing::prelude::*;
use support::studio::{broker, build, built_with_storage, offer, session};
use support::*;

async fn publish(app: &Application, fx: &Fixture, broker: &str, offer: &str, artifact: &str) {
    let token = session(app, broker, "tenant-a").await;
    let package = app
        .get(format!("/api/v1/studio/offers/{offer}/preview"))
        .token(&token)
        .await
        .json();
    let binding = package["binding"]["digest"].as_str().unwrap().to_owned();
    let token = session(app, broker, "tenant-a").await;
    let id = app
        .post(format!("/api/v1/studio/offers/{offer}/publication"))
        .token(&token)
        .json(json!({ "bindingDigest": binding }))
        .await
        .json()["id"]
        .as_str()
        .unwrap()
        .to_owned();
    app.post(fx.env_url(&format!("/publication-requests/{id}/approve")))
        .token(&fx.publisher_token)
        .json(json!({ "artifactDigest": artifact, "bindingDigest": binding }))
        .await
        .assert_ok();
}

async fn rollback(app: &Application, broker: &str, tenant: &str, target: &str, expected: &str) -> TestResponse {
    let token = session(app, broker, tenant).await;
    app.post(format!("/api/v1/studio/features/{FEATURE}/rollback"))
        .token(&token)
        .json(json!({ "targetArtifactDigest": target, "expectedArtifactDigest": expected }))
        .await
}

async fn generation() -> laravel::Result<i64> {
    Ok(DeploymentSnapshot::query()
        .order_by(DeploymentSnapshot::generation.desc())
        .first()
        .await?
        .or_abort(500)?
        .generation)
}

#[laravel::test]
async fn a_compatible_rollback_restores_the_earlier_revision_as_a_new_generation(
    app: Application,
) -> laravel::Result<()> {
    let _disk = storage::fake("s3")?;
    let fx = fixture().await;
    let broker = broker(&fx, &["tenant-a", "tenant-b"]).await;
    let (contract, _, first) = approved_artifact(&app, &fx, "1.0.0").await;
    install(&app, &fx, "tenant-a", &first).await.assert_ok();
    let (run, second) = build(&app, &fx, &contract, "1.1.0", &built_with_storage("1.1.0", 1)).await;
    let offered = offer(&app, &fx, run, &second).await;
    publish(&app, &fx, &broker, &offered, &second).await;
    let before = generation().await?;

    rollback(&app, &broker, "tenant-a", &first, &first)
        .await
        .assert_status(409)
        .assert_json(json!({ "code": "stale_revision" }));
    // Another tenant has no installation of it to roll back.
    rollback(&app, &broker, "tenant-b", &first, &second)
        .await
        .assert_not_found();

    rollback(&app, &broker, "tenant-a", &first, &second)
        .await
        .assert_created()
        .assert_json(json!({ "kind": "rollback", "state": "deploying", "artifactDigest": first }));
    let installation = Installation::query().first().await?.or_abort(500)?;
    let request = PublicationRequest::query()
        .filter(PublicationRequest::kind.eq(PublicationKind::Rollback))
        .first()
        .await?
        .or_abort(500)?;
    assert_eq!(installation.artifact_id, request.artifact_id);
    assert_eq!(installation.grants.as_slice(), ["jobs.read"]);
    assert_eq!(generation().await?, before + 1);
    let latest = DeploymentSnapshot::query()
        .order_by(DeploymentSnapshot::generation.desc())
        .first()
        .await?
        .or_abort(500)?;
    assert_eq!(latest.payload["installations"][0]["artifact"], first);
    app.assert_database_has(
        "audit_events",
        json!({ "action": "installation.rolled_back", "reason": "Studio rollback" }),
    )
    .await;
    assert!(verify_all_generations().await >= 3);

    Ok(())
}

#[laravel::test]
async fn a_rollback_that_could_not_keep_newer_records_is_refused(app: Application) -> laravel::Result<()> {
    let _disk = storage::fake("s3")?;
    let fx = fixture().await;
    let broker = broker(&fx, &["tenant-a"]).await;
    let (contract, _, first) = approved_artifact(&app, &fx, "1.0.0").await;
    install(&app, &fx, "tenant-a", &first).await.assert_ok();
    let (run, second) = build(&app, &fx, &contract, "2.0.0", &built_with_storage("2.0.0", 2)).await;
    let offered = offer(&app, &fx, run, &second).await;
    publish(&app, &fx, &broker, &offered, &second).await;
    let before = generation().await?;

    let refused = rollback(&app, &broker, "tenant-a", &first, &second).await;
    refused.assert_status(409).assert_json(json!({
        "code": "rollback_incompatible",
        "details": { "issues": [{ "code": "version_decreased", "at": "inspections", "againstVersion": "2.0.0" }] }
    }));
    let message = refused.json()["message"].as_str().unwrap().to_owned();
    assert!(message.starts_with("Revision 1.0.0 cannot be restored"), "{message}");
    assert_eq!(generation().await?, before);
    let installation = Installation::query().first().await?.or_abort(500)?;
    let current = app::models::Artifact::find(installation.artifact_id)
        .await?
        .or_abort(500)?;
    assert_eq!(current.digest, second);

    Ok(())
}
