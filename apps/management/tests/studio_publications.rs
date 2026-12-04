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
    let token = session(&app, &broker, "tenant-a").await;
    app.get(format!("/api/v1/studio/publications/{id}"))
        .token(&token)
        .await
        .assert_ok()
        .assert_json(json!({ "state": "active" }));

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
