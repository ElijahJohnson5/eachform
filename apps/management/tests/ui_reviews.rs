//! The Console's review flow: the inbox lists an application's waiting Studio requests, the
//! request page shows what approving binds (and submits exactly that), stale or unauthorized
//! decisions are refused, and nothing reaches across organizations, applications or environments.

#![allow(clippy::unwrap_used)]

mod support;

use app::models::{Installation, InstallationRevision, PublicationRequest, PublicationState};
use laravel::storage;
use laravel::testing::prelude::*;
use serde_json::Value;
use support::studio::{broker, build, built_with_storage, offer, session};
use support::*;

fn app_url(fx: &Fixture, rest: &str) -> String {
    format!("/orgs/{}/apps/{}{rest}", fx.organization.slug, fx.application.slug)
}

fn request_url(fx: &Fixture, id: &str, rest: &str) -> String {
    app_url(fx, &format!("/environments/{}/reviews/{id}{rest}", fx.environment.name))
}

/// 1.0.0 installed for tenant-a, 2.0.0 offered, and tenant-a's waiting request for it:
/// `(artifact 2.0.0, binding digest, request id)`.
async fn waiting(app: &Application, fx: &Fixture) -> (String, String, String) {
    let broker = broker(fx, &["tenant-a"]).await;
    let (contract, _, first) = approved_artifact(app, fx, "1.0.0").await;
    install(app, fx, "tenant-a", &first).await.assert_ok();
    let (run, second) = build(app, fx, &contract, "2.0.0", &built_with_storage("2.0.0", 1)).await;
    let offer = offer(app, fx, run, &second).await;
    let token = session(app, &broker, "tenant-a").await;
    let preview: Value = app
        .get(format!("/api/v1/studio/offers/{offer}/preview"))
        .token(&token)
        .await
        .json();
    let binding = preview["binding"]["digest"].as_str().unwrap().to_owned();
    // A Studio session token serves one request.
    let token = session(app, &broker, "tenant-a").await;
    let created = app
        .post(format!("/api/v1/studio/offers/{offer}/publication"))
        .token(&token)
        .json(json!({ "bindingDigest": binding }))
        .await;
    created.assert_created();
    let id = created.json()["id"].as_str().unwrap().to_owned();
    (second, binding, id)
}

#[laravel::test]
async fn the_inbox_and_request_page_show_what_approving_binds(app: Application) -> laravel::Result<()> {
    let _disk = storage::fake("s3")?;
    let fx = fixture().await;
    let (artifact, binding, id) = waiting(&app, &fx).await;

    app.get(app_url(&fx, "/reviews"))
        .acting_as(&fx.viewer)
        .await
        .assert_inertia()
        .component("reviews/Index")
        .has_count("inbox.waiting", 1)
        .equals("inbox.waiting.0.id", id.as_str())
        .equals("inbox.waiting.0.tenant.externalId", "tenant-a")
        .equals("inbox.waiting.0.version", "2.0.0")
        .equals("inbox.waiting.0.summary.firstPublish", false)
        .equals("nav.apps.0.pendingReviews", 1);

    let page = app.get(request_url(&fx, &id, "")).acting_as(&fx.viewer).await;
    page.assert_inertia()
        .component("reviews/Show")
        .equals("detail.request.state", "awaiting_approval")
        .equals("detail.status.state", "awaiting_approval")
        .equals("detail.decision.artifactDigest", artifact.as_str())
        .equals("detail.decision.bindingDigest", binding.as_str())
        .equals("detail.freshness.current", true)
        .equals("detail.base.version", "1.0.0")
        .equals("detail.review.hostDecides", true)
        .has("detail.fixtures.records");

    // The same id under another environment or application is not found.
    app.get(app_url(&fx, &format!("/environments/production/reviews/{id}")))
        .acting_as(&fx.viewer)
        .await
        .assert_not_found();
    app.get(format!(
        "/orgs/{}/apps/other/environments/{}/reviews/{id}",
        fx.organization.slug, fx.environment.name
    ))
    .acting_as(&fx.viewer)
    .await
    .assert_not_found();
    app.get(request_url(&fx, "01a24503-0000-7000-8000-000000000000", ""))
        .acting_as(&fx.viewer)
        .await
        .assert_not_found();
    Ok(())
}

#[laravel::test]
async fn another_organization_cannot_see_or_decide_a_request(app: Application) -> laravel::Result<()> {
    let _disk = storage::fake("s3")?;
    let ours = fixture_named("acme", "fieldservice").await;
    let theirs = fixture_named("globex", "billing").await;
    let (artifact, binding, id) = waiting(&app, &ours).await;

    // Their inbox does not list our request...
    app.get(app_url(&theirs, "/reviews"))
        .acting_as(&theirs.owner)
        .await
        .assert_inertia()
        .has_count("inbox.waiting", 0);
    // ...our paths are not theirs, and our id under their paths is not found.
    for url in [request_url(&ours, &id, ""), request_url(&theirs, &id, "")] {
        app.get(url).acting_as(&theirs.owner).await.assert_not_found();
    }
    for base in [request_url(&ours, &id, ""), request_url(&theirs, &id, "")] {
        app.post(format!("{base}/approval"))
            .acting_as(&theirs.owner)
            .json(json!({ "artifact_digest": artifact, "binding_digest": binding, "evidence": [] }))
            .await
            .assert_not_found();
        app.post(format!("{base}/refusal"))
            .acting_as(&theirs.owner)
            .form([("reason", "not yours")])
            .await
            .assert_not_found();
    }
    assert_eq!(
        PublicationRequest::query().first().await?.or_abort(500)?.state,
        PublicationState::AwaitingApproval
    );
    Ok(())
}

#[laravel::test]
async fn a_publisher_approves_from_the_console(app: Application) -> laravel::Result<()> {
    let _disk = storage::fake("s3")?;
    let fx = fixture().await;
    let (artifact, binding, id) = waiting(&app, &fx).await;
    let page = request_url(&fx, &id, "");

    // Members without the approve and install abilities are refused, whatever they submit.
    for member in [&fx.viewer, &fx.engineer] {
        app.post(request_url(&fx, &id, "/approval"))
            .acting_as(member)
            .json(json!({ "artifact_digest": artifact, "binding_digest": binding, "evidence": [] }))
            .await
            .assert_forbidden();
    }
    // A digest other than the one shown is refused and publishes nothing.
    let mismatched = app
        .post(request_url(&fx, &id, "/approval"))
        .acting_as(&fx.publisher)
        .json(json!({ "artifact_digest": artifact, "binding_digest": digest(b"other"), "evidence": [] }))
        .await;
    mismatched.assert_redirect_to(page.clone());
    app.get(page.clone())
        .acting_as(&fx.publisher)
        .with_cookies_from(&mismatched)
        .await
        .assert_inertia()
        .flash("decision.code", "binding_mismatch");

    let approved = app
        .post(request_url(&fx, &id, "/approval"))
        .acting_as(&fx.publisher)
        .json(json!({ "artifact_digest": artifact, "binding_digest": binding, "evidence": [] }))
        .await;
    approved.assert_redirect_to(page.clone());
    let request = PublicationRequest::query().first().await?.or_abort(500)?;
    assert_eq!(request.state, PublicationState::Approved);
    let installation = Installation::query().first().await?.or_abort(500)?;
    let revision = InstallationRevision::query()
        .filter(InstallationRevision::installation_id.eq(installation.id))
        .order_by(InstallationRevision::id.desc())
        .first()
        .await?
        .or_abort(500)?;
    assert_eq!(revision.publication_request_id, Some(request.id));
    assert_eq!(installation.artifact_id, request.artifact_id);
    app.get(page)
        .acting_as(&fx.publisher)
        .with_cookies_from(&approved)
        .await
        .assert_inertia()
        .equals("detail.request.state", "approved")
        .equals("detail.status.state", "deploying")
        .has_flash("toast");
    // The API path decides the same requests: repeating the approval there is idempotent.
    app.post(fx.env_url(&format!("/publication-requests/{id}/approve")))
        .token(&fx.publisher_token)
        .json(json!({ "artifactDigest": artifact, "bindingDigest": binding }))
        .await
        .assert_ok()
        .assert_json(json!({ "state": "approved" }));
    Ok(())
}

#[laravel::test]
async fn a_request_that_changed_since_it_was_opened_is_not_approved(app: Application) -> laravel::Result<()> {
    let _disk = storage::fake("s3")?;
    let fx = fixture().await;
    let (artifact, binding, id) = waiting(&app, &fx).await;
    let page = request_url(&fx, &id, "");

    // The provider turns off tenant-a's installed revision: the request's base changed.
    app.post(fx.installation_url("tenant-a", "/disable"))
        .token(&fx.publisher_token)
        .json(json!({ "reason": "incident" }))
        .await
        .assert_ok();
    // Opening the page says so without changing anything.
    app.get(page.clone())
        .acting_as(&fx.publisher)
        .await
        .assert_inertia()
        .equals("detail.freshness.current", false)
        .equals("detail.freshness.changed.0", "base");
    assert_eq!(
        PublicationRequest::query().first().await?.or_abort(500)?.state,
        PublicationState::AwaitingApproval
    );

    let refused = app
        .post(request_url(&fx, &id, "/approval"))
        .acting_as(&fx.publisher)
        .json(json!({ "artifact_digest": artifact, "binding_digest": binding, "evidence": [] }))
        .await;
    refused.assert_redirect_to(page.clone());
    app.get(page)
        .acting_as(&fx.publisher)
        .with_cookies_from(&refused)
        .await
        .assert_inertia()
        .flash("decision.code", "stale_approval")
        .flash("decision.details.changed.0", "base")
        .equals("detail.request.state", "stale");
    assert_eq!(
        PublicationRequest::query().first().await?.or_abort(500)?.state,
        PublicationState::Stale
    );
    Ok(())
}

#[laravel::test]
async fn a_publisher_refuses_with_a_reason(app: Application) -> laravel::Result<()> {
    let _disk = storage::fake("s3")?;
    let fx = fixture().await;
    let (_, _, id) = waiting(&app, &fx).await;
    let page = request_url(&fx, &id, "");

    app.post(request_url(&fx, &id, "/refusal"))
        .acting_as(&fx.viewer)
        .form([("reason", "no")])
        .await
        .assert_forbidden();
    app.post(request_url(&fx, &id, "/refusal"))
        .acting_as(&fx.publisher)
        .from(&page)
        .form([("reason", "")])
        .await
        .assert_redirect_back_with_errors(&["reason"]);

    app.post(request_url(&fx, &id, "/refusal"))
        .acting_as(&fx.publisher)
        .form([("reason", "Birch stays on the shared release until January.")])
        .await
        .assert_redirect_to(page.clone());
    let request = PublicationRequest::query().first().await?.or_abort(500)?;
    assert_eq!(request.state, PublicationState::Refused);
    assert_eq!(
        request.decision_reason.as_deref(),
        Some("Birch stays on the shared release until January.")
    );
    app.get(page)
        .acting_as(&fx.viewer)
        .await
        .assert_inertia()
        .equals("detail.status.state", "refused")
        .equals("detail.decidedBy", fx.publisher.name.as_str());
    Ok(())
}

#[laravel::test]
async fn the_overview_lists_what_needs_attention_and_links_features(app: Application) -> laravel::Result<()> {
    let _disk = storage::fake("s3")?;
    let fx = fixture().await;
    let (_, _, id) = waiting(&app, &fx).await;

    // The latest build of the feature fails.
    let (revision, _) = push_draft(&app, &fx, "3.0.0").await;
    let run = queue_build(&app, &fx, revision).await;
    let leased = lease(&app, &fx).await;
    let token = leased["leaseToken"].as_str().unwrap().to_owned();
    let built = Built::new("3.0.0", "failed");
    upload(&app, &fx, run, &token, &built.report).await.assert_no_content();
    complete(
        &app,
        &fx,
        run,
        json!({ "leaseToken": token, "outcome": "failed", "report": built.report_ref() }),
    )
    .await
    .assert_no_content();

    let overview = app.get(app_url(&fx, "")).acting_as(&fx.viewer).await;
    let page = overview.assert_inertia();
    page.component("applications/Show")
        .equals("attention.0.kind", "review_waiting")
        .equals("attention.0.id", id.as_str())
        .equals("attention.0.tenant.externalId", "tenant-a")
        .has("health.0.name")
        .equals("activity.0.kind", "requested");
    let kinds: Vec<String> = page
        .prop("attention")
        .and_then(Value::as_array)
        .unwrap()
        .iter()
        .filter_map(|item| item["kind"].as_str().map(str::to_owned))
        .collect();
    assert!(kinds.contains(&"build_failed".to_owned()), "{kinds:?}");
    let failed = page
        .prop("attention")
        .and_then(Value::as_array)
        .unwrap()
        .iter()
        .find(|item| item["kind"] == "build_failed")
        .cloned()
        .unwrap();
    assert_eq!(failed["id"], json!(run.to_string()));

    app.get(app_url(&fx, "/features"))
        .acting_as(&fx.viewer)
        .await
        .assert_inertia()
        .component("features/Index")
        .equals("features.0.slug", FEATURE)
        // No runtime acknowledged the generation yet, so tenant-a's 1.0.0 is still deploying.
        .equals("features.0.deploying", 1)
        .equals("features.0.live", 0)
        .equals("features.0.waiting", 1);
    app.get(app_url(&fx, &format!("/features/{FEATURE}")))
        .acting_as(&fx.viewer)
        .await
        .assert_inertia()
        .component("features/Show")
        .equals("tenants.0.tenant.externalId", "tenant-a")
        .equals("tenants.0.revision.version", "1.0.0")
        .equals("tenants.0.state", "deploying")
        .equals("tenants.0.waiting.id", id.as_str());
    app.get(app_url(&fx, "/activity"))
        .acting_as(&fx.viewer)
        .await
        .assert_inertia()
        .component("activity/Index")
        .equals("activity.0.kind", "requested")
        .equals("activity.0.request", id.as_str());
    app.get(app_url(&fx, "/environments"))
        .acting_as(&fx.viewer)
        .await
        .assert_inertia()
        .component("environments/Index")
        .equals("environments.0.name", fx.environment.name.as_str());
    Ok(())
}
