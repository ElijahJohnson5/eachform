//! Studio rollback (ADR-0020, ADR-0027): a tenant admin restores an earlier revision of the
//! tenant's own installation as a new generation, unless that revision could not keep the records
//! saved since. A restore is decided by the publish policy like a publish, with no exception.

#![allow(clippy::unwrap_used)]

mod support;

use app::models::{DeploymentSnapshot, Installation, PublicationDecision, PublicationKind, PublicationRequest};
use laravel::storage;
use laravel::testing::TestResponse;
use laravel::testing::prelude::*;
use support::policy::{declared_build, register_catalog, use_preset};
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

    // A restore has no exception from the publish policy: under Review everything it waits.
    let asked = rollback(&app, &broker, "tenant-a", &first, &second).await;
    asked
        .assert_created()
        .assert_json(json!({ "kind": "rollback", "state": "awaiting_approval", "artifactDigest": first }));
    assert_eq!(asked.json()["decision"]["outcome"], "review");
    assert_eq!(generation().await?, before);
    let request = PublicationRequest::query()
        .filter(PublicationRequest::kind.eq(PublicationKind::Rollback))
        .first()
        .await?
        .or_abort(500)?;
    let decision = PublicationDecision::query()
        .filter(PublicationDecision::publication_request_id.eq(request.id))
        .first()
        .await?
        .or_abort(500)?;
    // The earlier approval is evidence on the decision, not a reason to skip it.
    assert_eq!(
        decision.evidence.as_ref().unwrap()["priorApproval"]["artifact"],
        json!(first)
    );
    app.post(fx.env_url(&format!("/reviews/{}/approve", request.id)))
        .token(&fx.publisher_token)
        .await
        .assert_ok()
        .assert_json(json!({ "kind": "rollback", "state": "approved" }));
    let installation = Installation::query().first().await?.or_abort(500)?;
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

#[laravel::test]
async fn a_restore_the_policy_permits_needs_no_provider_and_a_guard_still_waits(
    app: Application,
) -> laravel::Result<()> {
    let _disk = storage::fake("s3")?;
    let fx = fixture().await;
    let broker = broker(&fx, &["tenant-a"]).await;
    let contract = activate_contract(&app, &fx).await;
    register_catalog(&app, &fx, &contract).await;
    use_preset(&app, &fx, "open").await;
    // 1.0.0 declarative, then the guarded 1.1.0, then the declarative 1.2.0, all installed.
    let (run, plain) = declared_build(&app, &fx, &contract, "1.0.0").await;
    approve(&app, &fx, run, &plain).await;
    install(&app, &fx, "tenant-a", &plain).await.assert_ok();
    let (run, guarded) = build_artifact(&app, &fx, &contract, "1.1.0").await;
    approve(&app, &fx, run, &guarded).await;
    install(&app, &fx, "tenant-a", &guarded).await.assert_ok();
    let (run, latest) = declared_build(&app, &fx, &contract, "1.2.0").await;
    approve(&app, &fx, run, &latest).await;
    install(&app, &fx, "tenant-a", &latest).await.assert_ok();

    // Restoring the guarded revision raises the guard floor: a provider reviews it.
    let waiting = rollback(&app, &broker, "tenant-a", &guarded, &latest).await;
    waiting
        .assert_created()
        .assert_json(json!({ "state": "awaiting_approval" }));
    let reasons = waiting.json()["decision"]["reasons"].clone();
    assert!(
        reasons
            .as_array()
            .unwrap()
            .iter()
            .any(|reason| reason["code"] == "floor.guard"),
        "{reasons}"
    );

    // Restoring the declarative 1.0.0 is permitted and restored at once, by the policy.
    let before = generation().await?;
    let restored = rollback(&app, &broker, "tenant-a", &plain, &latest).await;
    restored
        .assert_created()
        .assert_json(json!({ "kind": "rollback", "state": "deploying", "artifactDigest": plain }));
    assert_eq!(restored.json()["decision"]["decidedBy"], "policy");
    assert_eq!(generation().await?, before + 1);
    let installation = Installation::query().first().await?.or_abort(500)?;
    let current = app::models::Artifact::find(installation.artifact_id)
        .await?
        .or_abort(500)?;
    assert_eq!(current.digest, plain);
    app.assert_database_has(
        "audit_events",
        json!({ "action": "installation.rolled_back", "actor_type": "policy" }),
    )
    .await;
    // The waiting guard restore went stale under it.
    let stale = PublicationRequest::query()
        .filter(PublicationRequest::state.eq(app::models::PublicationState::Stale))
        .count()
        .await?;
    assert_eq!(stale, 1);
    Ok(())
}
