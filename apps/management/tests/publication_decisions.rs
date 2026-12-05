//! Provider reviews and the decision log (ADR-0027): requests the policy sent to review are
//! approved or refused by id, re-evaluated under the policy in force; every decision is recorded
//! and listed; a draft policy is simulated over recorded facts; other organizations find nothing.

#![allow(clippy::unwrap_used)]

mod support;

use app::models::{
    Artifact, DecisionActor, DecisionOutcome, Installation, PublicationDecision, PublicationRequest, PublicationState,
};
use laravel::storage;
use laravel::testing::prelude::*;
use serde_json::Value;
use support::policy::{self, declared_build, offer_with_catalog, preset, publish, register_catalog, use_preset};
use support::studio::{self, broker};
use support::*;

struct Waiting {
    fx: Fixture,
    broker: String,
    contract: String,
    catalog: String,
    candidate: String,
    id: String,
}

/// A declarative 1.0.0 installed for tenant-a, a 1.1.0 offered with the registered catalog, and
/// tenant-a's request for it waiting under Review everything.
async fn waiting(app: &Application) -> Waiting {
    let fx = fixture().await;
    let broker = broker(&fx, &["tenant-a", "tenant-b"]).await;
    let contract = activate_contract(app, &fx).await;
    let (run, base) = declared_build(app, &fx, &contract, "1.0.0").await;
    approve(app, &fx, run, &base).await;
    install(app, &fx, "tenant-a", &base).await.assert_ok();
    let catalog = register_catalog(app, &fx, &contract).await;
    let (run, candidate) = declared_build(app, &fx, &contract, "1.1.0").await;
    let offer = offer_with_catalog(app, &fx, run, &candidate, &catalog).await;
    let (_, published) = publish(app, &broker, "tenant-a", &offer).await;
    published
        .assert_created()
        .assert_json(json!({ "state": "awaiting_approval" }));
    let id = published.json()["id"].as_str().unwrap().to_owned();
    Waiting {
        fx,
        broker,
        contract,
        catalog,
        candidate,
        id,
    }
}

fn review_url(fx: &Fixture, id: &str, verb: &str) -> String {
    fx.env_url(&format!("/reviews/{id}/{verb}"))
}

async fn decisions(app: &Application, fx: &Fixture, query: &str) -> Vec<Value> {
    let response = app
        .get(fx.env_url(&format!("/publication-decisions{query}")))
        .token(&fx.viewer_token)
        .await;
    response.assert_ok();
    response.json()["decisions"].as_array().unwrap().clone()
}

#[laravel::test]
async fn a_review_is_approved_by_id_with_the_binding_the_request_stores(app: Application) -> laravel::Result<()> {
    let _disk = storage::fake("s3")?;
    let w = waiting(&app).await;
    let fx = &w.fx;

    let queue = app.get(fx.env_url("/reviews")).token(&fx.viewer_token).await;
    queue.assert_ok();
    let reviews = queue.json()["reviews"].clone();
    assert_eq!(reviews[0]["id"], json!(w.id));
    assert_eq!(reviews[0]["decision"]["outcome"], "review", "{reviews}");
    assert!(!reviews[0]["decision"]["reasons"].as_array().unwrap().is_empty());
    app.get(fx.env_url(&format!("/reviews/{}", w.id)))
        .token(&fx.viewer_token)
        .await
        .assert_ok()
        .assert_json(json!({ "id": w.id, "bindingDigest": reviews[0]["bindingDigest"] }));

    for token in [&fx.viewer_token, &fx.engineer_token] {
        app.post(review_url(fx, &w.id, "approve"))
            .token(token)
            .await
            .assert_forbidden();
    }
    // A pin naming anything else is refused.
    app.post(review_url(fx, &w.id, "approve"))
        .token(&fx.publisher_token)
        .json(json!({ "bindingDigest": digest(b"other") }))
        .await
        .assert_status(409)
        .assert_json(json!({ "code": "binding_mismatch" }));

    let approved = app
        .post(review_url(fx, &w.id, "approve"))
        .token(&fx.publisher_token)
        .await;
    approved.assert_ok().assert_json(json!({ "state": "approved" }));
    let installation = Installation::query().first().await?.or_abort(500)?;
    let installed = Artifact::find(installation.artifact_id).await?.or_abort(500)?;
    assert_eq!(installed.digest, w.candidate);
    assert!(installed.approved_by.is_some());

    // Approving again changes nothing and records nothing twice.
    app.post(review_url(fx, &w.id, "approve"))
        .token(&fx.publisher_token)
        .await
        .assert_ok()
        .assert_json(json!({ "state": "approved" }));
    let recorded = PublicationDecision::query()
        .order_by(PublicationDecision::created_at.asc())
        .get()
        .await?;
    let who: Vec<(DecisionActor, DecisionOutcome)> = recorded.iter().map(|d| (d.actor_kind, d.outcome)).collect();
    assert_eq!(
        who,
        [
            (DecisionActor::Policy, DecisionOutcome::Review),
            (DecisionActor::User, DecisionOutcome::Permit)
        ]
    );
    assert_eq!(recorded[1].evidence.as_ref().unwrap()["review"], json!(recorded[0].id));

    // The log lists both, filtered; the detail carries the facts and the evaluation.
    assert_eq!(decisions(&app, fx, "").await.len(), 2);
    let by_user = decisions(&app, fx, "?decidedBy=user").await;
    assert_eq!(by_user.len(), 1);
    assert_eq!(by_user[0]["decidedBy"], "provider");
    assert_eq!(decisions(&app, fx, "?outcome=review&tenant=tenant-a").await.len(), 1);
    assert!(decisions(&app, fx, "?tenant=tenant-b").await.is_empty());
    app.get(fx.env_url("/publication-decisions?outcome=maybe"))
        .token(&fx.viewer_token)
        .await
        .assert_status(422);
    let detail = app
        .get(fx.env_url(&format!("/publication-decisions/{}", recorded[0].id)))
        .token(&fx.viewer_token)
        .await;
    detail.assert_ok();
    let detail = detail.json();
    assert!(detail["changeFacts"]["facts"].is_array(), "{detail}");
    assert_eq!(detail["evaluation"]["outcome"], "review");
    assert_eq!(detail["request"], json!(w.id));
    Ok(())
}

#[laravel::test]
async fn a_review_is_refused_by_id_with_a_reason_the_tenant_sees(app: Application) -> laravel::Result<()> {
    let _disk = storage::fake("s3")?;
    let w = waiting(&app).await;
    let fx = &w.fx;

    app.post(review_url(fx, &w.id, "refuse"))
        .token(&fx.publisher_token)
        .json(json!({ "reason": "  " }))
        .await
        .assert_status(422);
    app.post(review_url(fx, &w.id, "refuse"))
        .token(&fx.publisher_token)
        .json(json!({ "reason": "Talk to us about the checklist first." }))
        .await
        .assert_ok()
        .assert_json(json!({ "state": "refused" }));
    let shown = policy::shown(&app, &w.broker, "tenant-a", &w.id).await;
    assert_eq!(shown["state"], "refused", "{shown}");
    assert_eq!(shown["reason"], "Talk to us about the checklist first.");
    let refusal = PublicationDecision::query()
        .filter(PublicationDecision::actor_kind.eq(DecisionActor::User))
        .first()
        .await?
        .or_abort(500)?;
    assert_eq!(refusal.outcome, DecisionOutcome::Deny);
    app.assert_database_has("audit_events", json!({ "action": "publication.refused" }))
        .await;
    Ok(())
}

#[laravel::test]
async fn every_decision_uses_the_policy_in_force_when_it_commits(app: Application) -> laravel::Result<()> {
    let _disk = storage::fake("s3")?;
    let w = waiting(&app).await;
    let fx = &w.fx;
    let first = PublicationDecision::query().first().await?.or_abort(500)?;
    let (run, newer) = declared_build(&app, fx, &w.contract, "1.2.0").await;
    let offer = offer_with_catalog(&app, fx, run, &newer, &w.catalog).await;

    // What the tenant previews is a prediction: a policy change before it publishes decides.
    use_preset(&app, fx, "open").await;
    let predicted = policy::preview(&app, &w.broker, "tenant-a", &offer).await;
    assert_eq!(predicted["decision"]["outcome"], "permit", "{predicted}");
    let mut scoped = preset(&app, fx, "open").await;
    scoped["preset"] = json!("custom");
    scoped["tenants"]["autoPublish"] = json!({ "only": ["tenant-z"] });
    let revision = policy::set_policy(&app, fx, &scoped).await;
    revision.assert_created();
    let scoped_digest = revision.json()["digest"].as_str().unwrap().to_owned();
    assert_ne!(first.policy_digest, scoped_digest);

    let binding = predicted["binding"]["digest"].as_str().unwrap();
    let asked = policy::ask(&app, &w.broker, "tenant-a", &offer, binding).await;
    asked
        .assert_created()
        .assert_json(json!({ "state": "awaiting_approval" }));
    let view = asked.json();
    assert_eq!(view["decision"]["reasons"][0]["code"], "tenant.scope", "{view}");
    let id = view["id"].as_str().unwrap().to_owned();
    let replaced = PublicationRequest::find(w.id.parse::<laravel::str::Uuid>().unwrap())
        .await?
        .or_abort(500)?;
    assert_eq!(replaced.state, PublicationState::Superseded);

    // The provider's approval is evaluated again, under the revision in force, and recorded so.
    app.post(review_url(fx, &id, "approve"))
        .token(&fx.publisher_token)
        .await
        .assert_ok()
        .assert_json(json!({ "state": "approved" }));
    let provider = PublicationDecision::query()
        .filter(PublicationDecision::actor_kind.eq(DecisionActor::User))
        .first()
        .await?
        .or_abort(500)?;
    assert_eq!(provider.policy_digest, scoped_digest);
    Ok(())
}

#[laravel::test]
async fn a_draft_policy_is_simulated_over_recorded_decisions(app: Application) -> laravel::Result<()> {
    let _disk = storage::fake("s3")?;
    let w = waiting(&app).await;
    let fx = &w.fx;
    let open = preset(&app, fx, "open").await;

    let simulated = app
        .post(fx.env_url("/publish-policy/simulate"))
        .token(&fx.viewer_token)
        .json(open)
        .await;
    simulated.assert_ok();
    let body = simulated.json();
    assert_eq!(body["considered"], 1, "{body}");
    assert_eq!(body["permit"], 1, "{body}");
    assert_eq!(body["changed"], 1, "{body}");
    assert_eq!(body["decisions"][0]["recorded"], "review");
    assert_eq!(body["decisions"][0]["simulated"], "permit");
    // Nothing was stored.
    assert_eq!(PublicationDecision::query().count().await?, 1);
    app.get(fx.env_url("/publish-policy"))
        .token(&fx.viewer_token)
        .await
        .assert_json(json!({ "revision": null }));
    Ok(())
}

#[laravel::test]
async fn another_organization_finds_no_policy_review_or_decision(app: Application) -> laravel::Result<()> {
    let _disk = storage::fake("s3")?;
    let w = waiting(&app).await;
    let theirs = fixture_named("globex", "billing").await;
    let decision = PublicationDecision::query().first().await?.or_abort(500)?;
    let ours = |rest: &str| w.fx.env_url(rest);

    // Their publisher, on our paths: everything is the same 404.
    let token = &theirs.publisher_token;
    app.get(ours("/publish-policy")).token(token).await.assert_not_found();
    app.get(ours("/reviews")).token(token).await.assert_not_found();
    app.get(ours(&format!("/reviews/{}", w.id)))
        .token(token)
        .await
        .assert_not_found();
    app.get(ours("/publication-decisions"))
        .token(token)
        .await
        .assert_not_found();
    app.get(ours(&format!("/publication-decisions/{}", decision.id)))
        .token(token)
        .await
        .assert_not_found();
    app.post(ours(&format!("/reviews/{}/approve", w.id)))
        .token(token)
        .await
        .assert_not_found();
    // Our ids on their own environment are not found either.
    app.post(theirs.env_url(&format!("/reviews/{}/approve", w.id)))
        .token(token)
        .await
        .assert_not_found();
    app.get(theirs.env_url(&format!("/publication-decisions/{}", decision.id)))
        .token(token)
        .await
        .assert_not_found();
    // Another tenant of ours cannot see tenant-a's request.
    let other = studio::session(&app, &w.broker, "tenant-b").await;
    app.get(format!("/api/v1/studio/publications/{}", w.id))
        .token(&other)
        .await
        .assert_not_found();
    let request = PublicationRequest::query().first().await?.or_abort(500)?;
    assert_eq!(request.state, PublicationState::AwaitingApproval);
    Ok(())
}
