//! Studio publication (ADR-0020): a tenant admin previews an offered revision and asks for it in
//! the tenant's own scope; a publisher approves exactly the bound artifact and grants; stale
//! approvals are refused; another tenant can neither see nor act on the request.

#![allow(clippy::unwrap_used)]

mod support;

use app::models::{Installation, PublicationRequest, PublicationState};
use laravel::storage;
use laravel::testing::TestResponse;
use laravel::testing::prelude::*;
use serde_json::Value;
use support::studio::{broker, build, built_with_storage, offer, session};
use support::*;

const FEATURES: &str = "/api/v1/studio/features";

async fn preview(app: &Application, broker: &str, tenant: &str, offer: &str) -> Value {
    let token = session(app, broker, tenant).await;
    let response = app
        .get(format!("/api/v1/studio/offers/{offer}/preview"))
        .token(&token)
        .await;
    response.assert_ok().assert_header("cache-control", "no-store");
    response.json()
}

async fn ask(app: &Application, broker: &str, tenant: &str, offer: &str, binding: &str) -> TestResponse {
    let token = session(app, broker, tenant).await;
    app.post(format!("/api/v1/studio/offers/{offer}/publication"))
        .token(&token)
        .json(json!({ "bindingDigest": binding }))
        .await
}

/// Tenant A's view of publication request `id`.
async fn publication(app: &Application, broker: &str, id: &str) -> Value {
    let token = session(app, broker, "tenant-a").await;
    let response = app.get(format!("/api/v1/studio/publications/{id}")).token(&token).await;
    response.assert_ok();
    response.json()
}

async fn decide(app: &Application, fx: &Fixture, id: &str, verb: &str, body: Value) -> TestResponse {
    app.post(fx.env_url(&format!("/publication-requests/{id}/{verb}")))
        .token(&fx.publisher_token)
        .json(body)
        .await
}

/// Contract active, 1.0.0 approved and installed for tenant-a, 2.0.0 built and offered.
async fn offered(app: &Application, fx: &Fixture) -> (String, String, String) {
    let (contract, _, first) = approved_artifact(app, fx, "1.0.0").await;
    install(app, fx, "tenant-a", &first).await.assert_ok();
    let (run, second) = build(app, fx, &contract, "2.0.0", &built_with_storage("2.0.0", 1)).await;
    let id = offer(app, fx, run, &second).await;
    (first, second, id)
}

#[laravel::test]
async fn a_tenant_admin_requests_and_a_publisher_approves_the_exact_artifact(app: Application) -> laravel::Result<()> {
    let _disk = storage::fake("s3")?;
    let fx = fixture().await;
    let broker = broker(&fx, &["tenant-a", "tenant-b"]).await;
    let (first, second, offer) = offered(&app, &fx).await;

    let token = session(&app, &broker, "tenant-a").await;
    let features = app.get(FEATURES).token(&token).await;
    features.assert_ok();
    let feature = &features.json()["features"][0];
    assert_eq!(feature["feature"], FEATURE);
    assert_eq!(feature["active"]["artifactDigest"], first);
    assert_eq!(feature["offers"][0]["artifactDigest"], second);

    let package = preview(&app, &broker, "tenant-a", &offer).await;
    assert_eq!(package["kind"], "tested_artifact");
    assert_eq!(package["fixtures"]["records"]["inspections"][0]["id"], "job-1");
    assert_eq!(package["review"]["hostDecides"], true);
    assert_eq!(package["active"]["artifactDigest"], first);
    let binding = package["binding"]["digest"].as_str().unwrap().to_owned();
    let document = &package["binding"]["document"];
    assert_eq!(document["artifact"], second);
    assert_eq!(document["tenant"], "tenant-a");
    assert_eq!(document["base"]["artifact"], first);
    assert_eq!(
        document["grants"]["permissions"],
        json!(["inspections.write", "jobs.read"])
    );

    let refused = ask(&app, &broker, "tenant-a", &offer, &digest(b"something else")).await;
    refused
        .assert_status(409)
        .assert_json(json!({ "code": "stale_revision" }));

    let created = ask(&app, &broker, "tenant-a", &offer, &binding).await;
    created
        .assert_created()
        .assert_json(json!({ "state": "awaiting_approval", "kind": "publish" }));
    let id = created.json()["id"].as_str().unwrap().to_owned();
    ask(&app, &broker, "tenant-a", &offer, &binding)
        .await
        .assert_created()
        .assert_json(json!({ "id": id }));

    // Another tenant cannot read or act on it, even knowing the id.
    let other = session(&app, &broker, "tenant-b").await;
    app.get(format!("/api/v1/studio/publications/{id}"))
        .token(&other)
        .await
        .assert_not_found();
    let tenant_b = preview(&app, &broker, "tenant-b", &offer).await;
    assert_eq!(tenant_b["binding"]["document"]["tenant"], "tenant-b");
    assert_ne!(tenant_b["binding"]["digest"], json!(binding));
    ask(&app, &broker, "tenant-b", &offer, &binding)
        .await
        .assert_status(409)
        .assert_json(json!({ "code": "stale_revision" }));
    // A Studio session is not a provider credential.
    app.post(fx.env_url(&format!("/publication-requests/{id}/approve")))
        .token(&session(&app, &broker, "tenant-a").await)
        .json(json!({ "artifactDigest": second, "bindingDigest": binding }))
        .await
        .assert_unauthorized();
    // Neither is an engineer's token: approval needs the publisher role.
    app.post(fx.env_url(&format!("/publication-requests/{id}/approve")))
        .token(&fx.engineer_token)
        .json(json!({ "artifactDigest": second, "bindingDigest": binding }))
        .await
        .assert_forbidden();

    decide(
        &app,
        &fx,
        &id,
        "approve",
        json!({ "artifactDigest": first, "bindingDigest": binding }),
    )
    .await
    .assert_status(409)
    .assert_json(json!({ "code": "binding_mismatch" }));
    decide(
        &app,
        &fx,
        &id,
        "approve",
        json!({ "artifactDigest": second, "bindingDigest": binding }),
    )
    .await
    .assert_ok()
    .assert_json(json!({ "state": "approved", "tenant": "tenant-a" }));

    let installation = Installation::query().first().await?.or_abort(500)?;
    let request = PublicationRequest::query().first().await?.or_abort(500)?;
    assert_eq!(installation.artifact_id, request.artifact_id);
    app.assert_database_has(
        "installation_revisions",
        json!({ "installation_id": installation.id.to_string(), "publication_request_id": id }),
    )
    .await;
    app.assert_database_has("audit_events", json!({ "action": "publication.approved" }))
        .await;

    // Approved is not active: no runtime has observed it yet.
    let token = session(&app, &broker, "tenant-a").await;
    app.get(format!("/api/v1/studio/publications/{id}"))
        .token(&token)
        .await
        .assert_ok()
        .assert_json(json!({ "state": "deploying" }));

    // A runtime acknowledges the generation that carries it.
    let latest = app::models::DeploymentSnapshot::query()
        .order_by(app::models::DeploymentSnapshot::generation.desc())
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
            "activeGeneration": latest.generation,
            "activeSnapshot": latest.snapshot_digest,
            "observedAt": "2026-12-03T10:00:00Z"
        }))
        .await
        .assert_no_content();
    // The revision guards job completion (ADR-0026): the runtime running it is not enough, the
    // app's coordinated guard rollout must enforce it at that generation (ADR-0021).
    let waiting = publication(&app, &broker, &id).await;
    assert_eq!(waiting["state"], "deploying");
    assert!(
        waiting["reason"]
            .as_str()
            .unwrap()
            .contains("Waiting for the app to switch on the job.beforeComplete guard")
    );
    let report = |state: &str, generation: i64, artifact: &str, message: Option<&str>| {
        json!({
            "tenant": "tenant-a",
            "hook": "job.beforeComplete",
            "state": state,
            "generation": generation,
            "guards": [{ "feature": FEATURE, "artifact": artifact }],
            "message": message,
        })
    };
    let rollouts = fx.env_url("/guard-rollouts");
    // Engineers cannot report rollouts: it is the publisher's (install) ability.
    app.post(&rollouts)
        .token(&fx.engineer_token)
        .json(report("open", latest.generation, &second, None))
        .await
        .assert_forbidden();
    app.post(&rollouts)
        .token(&fx.publisher_token)
        .json(report("staging", latest.generation, &second, None))
        .await
        .assert_created()
        .assert_json(json!({ "state": "staging", "tenant": "tenant-a" }));
    let staging = publication(&app, &broker, &id).await;
    assert_eq!(staging["state"], "deploying");
    assert_eq!(staging["guards"][0]["state"], "staging");
    assert!(
        staging["reason"]
            .as_str()
            .unwrap()
            .contains("staging this revision's job.beforeComplete guard"),
        "{staging}"
    );
    let refused = "activation of generation 9 refused: b has not attested readiness";
    app.post(&rollouts)
        .token(&fx.publisher_token)
        .json(report("blocked", latest.generation, &second, Some(refused)))
        .await
        .assert_created();
    let blocked = publication(&app, &broker, &id).await;
    assert_eq!(blocked["state"], "blocked");
    assert_eq!(
        blocked["reason"],
        format!("The app's job.beforeComplete guard rollout is blocked: {refused}")
    );
    assert!(
        blocked["nextStep"]
            .as_str()
            .unwrap()
            .contains("finish the guard rollout")
    );
    // Open, but for the earlier artifact or an older generation, is not this revision.
    app.post(&rollouts)
        .token(&fx.publisher_token)
        .json(report("open", latest.generation, &first, None))
        .await
        .assert_created();
    let other = publication(&app, &broker, &id).await;
    assert_eq!(other["state"], "deploying");
    assert!(
        other["reason"]
            .as_str()
            .unwrap()
            .contains("still enforces another job.beforeComplete guard set"),
        "{other}"
    );
    app.post(&rollouts)
        .token(&fx.publisher_token)
        .json(report("open", latest.generation - 1, &second, None))
        .await
        .assert_created();
    let older = publication(&app, &broker, &id).await;
    assert_eq!(older["state"], "deploying");
    assert!(
        older["reason"]
            .as_str()
            .unwrap()
            .contains(&format!("from generation {}", latest.generation - 1)),
        "{older}"
    );
    app.post(&rollouts)
        .token(&fx.publisher_token)
        .json(report("open", latest.generation, &second, None))
        .await
        .assert_created();
    let active = publication(&app, &broker, &id).await;
    assert_eq!(active["state"], "active");
    assert_eq!(active["guards"][0]["generation"], latest.generation);
    app.assert_database_has("audit_events", json!({ "action": "guard_rollout.reported" }))
        .await;

    Ok(())
}

#[laravel::test]
async fn an_approval_is_stale_once_anything_bound_changes(app: Application) -> laravel::Result<()> {
    let _disk = storage::fake("s3")?;
    let fx = fixture().await;
    let broker = broker(&fx, &["tenant-a"]).await;
    let (_, second, offer) = offered(&app, &fx).await;
    let binding = preview(&app, &broker, "tenant-a", &offer).await["binding"]["digest"]
        .as_str()
        .unwrap()
        .to_owned();
    let id = ask(&app, &broker, "tenant-a", &offer, &binding).await.json()["id"]
        .as_str()
        .unwrap()
        .to_owned();

    // The provider disables the installed revision: the request's base changed.
    app.post(fx.installation_url("tenant-a", "/disable"))
        .token(&fx.publisher_token)
        .json(json!({ "reason": "incident" }))
        .await
        .assert_ok();
    let refused = decide(
        &app,
        &fx,
        &id,
        "approve",
        json!({ "artifactDigest": second, "bindingDigest": binding }),
    )
    .await;
    refused
        .assert_status(409)
        .assert_json(json!({ "code": "stale_approval", "details": { "changed": ["base"] } }));
    assert_eq!(
        PublicationRequest::query().first().await?.or_abort(500)?.state,
        PublicationState::Stale
    );
    decide(
        &app,
        &fx,
        &id,
        "approve",
        json!({ "artifactDigest": second, "bindingDigest": binding }),
    )
    .await
    .assert_status(409)
    .assert_json(json!({ "code": "stale_approval" }));
    let token = session(&app, &broker, "tenant-a").await;
    app.get(format!("/api/v1/studio/publications/{id}"))
        .token(&token)
        .await
        .assert_ok()
        .assert_json(json!({ "state": "stale" }));

    Ok(())
}

#[laravel::test]
async fn a_publisher_refuses_with_a_reason_the_tenant_sees(app: Application) -> laravel::Result<()> {
    let _disk = storage::fake("s3")?;
    let fx = fixture().await;
    let broker = broker(&fx, &["tenant-a"]).await;
    let (_, _, offer) = offered(&app, &fx).await;
    let binding = preview(&app, &broker, "tenant-a", &offer).await["binding"]["digest"]
        .as_str()
        .unwrap()
        .to_owned();
    let id = ask(&app, &broker, "tenant-a", &offer, &binding).await.json()["id"]
        .as_str()
        .unwrap()
        .to_owned();

    decide(&app, &fx, &id, "refuse", json!({ "reason": "" }))
        .await
        .assert_unprocessable();
    decide(
        &app,
        &fx,
        &id,
        "refuse",
        json!({ "reason": "Wait for the spring release." }),
    )
    .await
    .assert_ok()
    .assert_json(json!({ "state": "refused" }));
    let token = session(&app, &broker, "tenant-a").await;
    app.get(format!("/api/v1/studio/publications/{id}"))
        .token(&token)
        .await
        .assert_ok()
        .assert_json(json!({ "state": "refused", "reason": "Wait for the spring release." }));

    Ok(())
}

#[laravel::test]
async fn a_runtime_failure_after_approval_shows_as_failed_with_what_to_do(app: Application) -> laravel::Result<()> {
    let _disk = storage::fake("s3")?;
    let fx = fixture().await;
    let broker = broker(&fx, &["tenant-a"]).await;
    let (_, second, offer) = offered(&app, &fx).await;
    let binding = preview(&app, &broker, "tenant-a", &offer).await["binding"]["digest"]
        .as_str()
        .unwrap()
        .to_owned();
    let id = ask(&app, &broker, "tenant-a", &offer, &binding).await.json()["id"]
        .as_str()
        .unwrap()
        .to_owned();
    decide(
        &app,
        &fx,
        &id,
        "approve",
        json!({ "artifactDigest": second, "bindingDigest": binding }),
    )
    .await
    .assert_ok();

    app.post("/api/v1/runtime/ack")
        .token(&fx.runtime_token)
        .json(json!({
            "protocol": 1,
            "instanceId": "runtime-1",
            "runtimeVersion": "0.1.0",
            "state": "error",
            "lastError": { "code": "artifact_unavailable", "message": "the artifact could not be fetched" },
            "observedAt": "2026-12-03T10:00:00Z"
        }))
        .await
        .assert_no_content();
    let token = session(&app, &broker, "tenant-a").await;
    app.get(format!("/api/v1/studio/publications/{id}"))
        .token(&token)
        .await
        .assert_ok()
        .assert_json(json!({
            "state": "failed",
            "reason": "The FieldOps runtime could not activate it (artifact_unavailable).",
        }));

    Ok(())
}

/// Studio opened on a host page asks which of the tenant's features already show there: the
/// installed revision's slots are the tenant's own, and another tenant of the same environment,
/// which has nothing installed, learns nothing about them.
#[laravel::test]
async fn the_features_say_where_the_installed_revision_shows_for_that_tenant_only(
    app: Application,
) -> laravel::Result<()> {
    let _disk = storage::fake("s3")?;
    let fx = fixture().await;
    let broker = broker(&fx, &["tenant-a", "tenant-b"]).await;
    offered(&app, &fx).await;

    let mine = app.get(FEATURES).token(&session(&app, &broker, "tenant-a").await).await;
    mine.assert_ok();
    let feature = &mine.json()["features"][0];
    assert_eq!(feature["feature"], FEATURE);
    assert_eq!(feature["active"]["slots"], json!(["job.details.sidebar"]));

    let theirs = app.get(FEATURES).token(&session(&app, &broker, "tenant-b").await).await;
    theirs.assert_ok();
    let body = theirs.json();
    let feature = &body["features"][0];
    assert_eq!(feature["feature"], FEATURE);
    assert_eq!(feature["active"], Value::Null);
    // What tenant-b may see is the offer it could start using, never tenant-a's installation.
    assert_eq!(feature["history"], json!([]));

    Ok(())
}
