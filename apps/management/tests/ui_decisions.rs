//! Publish policy decisions in the Console (ADR-0027): automatic publications, reviews and
//! refusals appear on the overview, the inbox, the activity feed (filterable) and a page per
//! decision; restores wait as restores and go stale when the installation moves; nothing reaches
//! across organizations or environments.

#![allow(clippy::unwrap_used)]

mod support;

use app::models::PublicationDecision;
use laravel::storage;
use laravel::testing::prelude::*;
use serde_json::Value;
use support::policy::{
    ask, declared_build, offer_with_catalog, offer_with_fixtures, publish, register_catalog, use_preset,
};
use support::studio::{broker, build, built_with_storage, declared, fixtures, offer, session};
use support::*;

fn app_page(fx: &Fixture, rest: &str) -> String {
    format!("/orgs/{}/apps/{}{rest}", fx.organization.slug, fx.application.slug)
}

fn env_page(fx: &Fixture, rest: &str) -> String {
    app_page(fx, &format!("/environments/{}{rest}", fx.environment.name))
}

struct Installed {
    fx: Fixture,
    broker: String,
    contract: String,
    catalog: String,
}

/// Contract active, a declarative 1.0.0 installed for tenant-a, the reference catalog registered.
async fn installed(app: &Application) -> Installed {
    let fx = fixture().await;
    let broker = broker(&fx, &["tenant-a", "tenant-b"]).await;
    let contract = activate_contract(app, &fx).await;
    let (run, base) = declared_build(app, &fx, &contract, "1.0.0").await;
    approve(app, &fx, run, &base).await;
    install(app, &fx, "tenant-a", &base).await.assert_ok();
    let catalog = register_catalog(app, &fx, &contract).await;
    Installed {
        fx,
        broker,
        contract,
        catalog,
    }
}

/// tenant-a publishes a declarative `version` offered with the catalog; returns the response body.
async fn tenant_publishes(app: &Application, w: &Installed, version: &str) -> Value {
    let (run, candidate) = declared_build(app, &w.fx, &w.contract, version).await;
    let offered = offer_with_catalog(app, &w.fx, run, &candidate, &w.catalog).await;
    let (_, published) = publish(app, &w.broker, "tenant-a", &offered).await;
    published.assert_created();
    published.json()
}

/// A declarative revision making the optional `notes` field required (saved records could not
/// follow), as tests/publish_policy.rs builds it.
fn required_notes(version: &str) -> Built {
    let mut built = declared(version).0;
    let at = built.files.iter().position(|(path, _)| path == "storage.json").unwrap();
    let mut storage: Value = serde_json::from_slice(&built.files[at].1).unwrap();
    storage["collections"]["inspections"]["record"]["required"]
        .as_array_mut()
        .unwrap()
        .push(json!("notes"));
    storage["collections"]["inspections"]["version"] = json!(2);
    let storage = canonical(&storage);
    let mut manifest: Value = serde_json::from_slice(&built.files[0].1).unwrap();
    manifest["storage"]["digest"] = json!(digest(&storage));
    built.files[0].1 = canonical(&manifest);
    built.files[at].1 = storage;
    built
}

#[laravel::test]
async fn an_automatic_publication_shows_how_it_was_decided(app: Application) -> laravel::Result<()> {
    let _disk = storage::fake("s3")?;
    let w = installed(&app).await;
    let fx = &w.fx;
    use_preset(&app, fx, "open").await;
    let published = tenant_publishes(&app, &w, "1.1.0").await;
    assert_eq!(published["state"], "deploying", "{published}");
    let decision = PublicationDecision::query().first().await?.or_abort(500)?;

    // No runtime has run it yet: the overview says it hasn't reached the tenant.
    app.get(app_page(fx, ""))
        .acting_as(&fx.viewer)
        .await
        .assert_inertia()
        .equals("attention.0.kind", "publication_pending")
        .equals("attention.0.decidedBy", "policy")
        .equals("attention.0.version", "1.1.0")
        .equals("attention.0.tenant.externalId", "tenant-a")
        .equals("activity.0.kind", "auto_published")
        .equals("activity.0.decision.id", decision.id.to_string().as_str())
        .equals("activity.0.decision.decidedBy", "policy")
        .equals("activity.0.decision.outcome", "permit")
        .satisfies("activity", |entries: Vec<Value>| entries.len() <= 6);

    let page = env_page(fx, &format!("/decisions/{}", decision.id));
    app.get(page.clone())
        .acting_as(&fx.viewer)
        .await
        .assert_inertia()
        .component("decisions/Show")
        .equals("detail.reading.decision.outcome", "permit")
        .equals("detail.reading.decision.decidedBy", "policy")
        .equals("detail.reading.decision.version", "1.1.0")
        .equals("detail.reading.policy.revision", 1)
        .equals("detail.reading.policy.preset", "open")
        .has("detail.reading.facts.0.summary")
        .has_count("detail.reading.reasons", 0)
        .has_count("detail.trail", 1)
        .has("detail.artifactDigest")
        .has("detail.inputs");

    // Another organization, another environment and an unknown id find nothing.
    let other = fixture_named("globex", "otherapp").await;
    app.get(page.clone()).acting_as(&other.owner).await.assert_not_found();
    let owner = app::actions::access::Member::of(&fx.owner, fx.organization.id).await?;
    let trace = app::actions::access::Trace::new();
    app::actions::environments::create(&owner, &trace, &fx.application.slug, "staging", 3600, false).await?;
    app.get(page.replace("/development/", "/staging/"))
        .acting_as(&fx.owner)
        .await
        .assert_not_found();
    app.get(env_page(fx, &format!("/decisions/{}", laravel::str::Uuid::max())))
        .acting_as(&fx.owner)
        .await
        .assert_not_found();
    Ok(())
}

#[laravel::test]
async fn activity_filters_by_tenant_feature_outcome_and_decider(app: Application) -> laravel::Result<()> {
    let _disk = storage::fake("s3")?;
    let w = installed(&app).await;
    let fx = &w.fx;
    use_preset(&app, fx, "open").await;
    tenant_publishes(&app, &w, "1.1.0").await;
    use_preset(&app, fx, "review-everything").await;
    let waiting = tenant_publishes(&app, &w, "1.2.0").await;
    let id = waiting["id"].as_str().unwrap();
    app.post(fx.env_url(&format!("/reviews/{id}/approve")))
        .token(&fx.publisher_token)
        .await
        .assert_ok();
    let activity = |query: &str| app_page(fx, &format!("/activity{query}"));

    let all = app.get(activity("")).acting_as(&fx.viewer).await;
    all.assert_inertia()
        .component("activity/Index")
        .equals("filters.outcome", Value::Null)
        .contains("options.tenants", json!({ "externalId": "tenant-a", "name": null }))
        .contains("options.features", FEATURE)
        .satisfies("activity", |entries: Vec<Value>| {
            let kinds: Vec<&str> = entries.iter().filter_map(|entry| entry["kind"].as_str()).collect();
            kinds == ["approved", "requested", "auto_published", "installed"]
        })
        // The request's reasons, phrased for the provider; the permit and the person's approval
        // carry none of their own.
        .has("activity.1.decision.why.0.code")
        .has_count("activity.2.decision.why", 0)
        .has_count("activity.0.decision.why", 0);

    let cases: [(&str, &[&str]); 8] = [
        ("?outcome=permit", &["approved", "auto_published"]),
        ("?decided=provider", &["approved"]),
        ("?decided=policy&outcome=review", &["requested"]),
        ("?tenant=tenant-a&decided=policy", &["requested", "auto_published"]),
        ("?tenant=tenant-b", &[]),
        ("?feature=no-such-feature", &[]),
        ("?outcome=maybe", &[]),
        ("?tenant=nobody", &[]),
    ];
    for (query, expected) in cases {
        app.get(activity(query))
            .acting_as(&fx.viewer)
            .await
            .assert_inertia()
            .satisfies("activity", |entries: Vec<Value>| {
                let kinds: Vec<&str> = entries.iter().filter_map(|entry| entry["kind"].as_str()).collect();
                assert_eq!(kinds, expected, "{query}");
                true
            });
    }
    app.get(activity(&format!("?feature={FEATURE}&outcome=permit")))
        .acting_as(&fx.viewer)
        .await
        .assert_inertia()
        .equals("filters.outcome", "permit")
        .equals("filters.feature", FEATURE)
        .has_count("activity", 2)
        .equals("activity.0.decision.decidedBy", "provider")
        .equals("activity.0.actor", fx.publisher.name.as_str());

    // Another organization finds no activity.
    let other = fixture_named("globex", "otherapp").await;
    app.get(activity("?outcome=permit"))
        .acting_as(&other.owner)
        .await
        .assert_not_found();
    Ok(())
}

#[laravel::test]
async fn the_inbox_says_why_requests_wait_and_lists_what_the_policy_refused(app: Application) -> laravel::Result<()> {
    let _disk = storage::fake("s3")?;
    let w = installed(&app).await;
    let fx = &w.fx;
    let waiting = tenant_publishes(&app, &w, "1.1.0").await;
    let id = waiting["id"].as_str().unwrap();

    app.get(app_page(fx, "/reviews"))
        .acting_as(&fx.viewer)
        .await
        .assert_inertia()
        .equals("inbox.waiting.0.id", id)
        .equals("inbox.waiting.0.origin", "offer")
        .satisfies("inbox.waiting.0.policyReasons", |reasons: Vec<Value>| {
            !reasons.is_empty() && reasons.iter().all(|reason| reason["code"].is_string())
        })
        .has_count("inbox.refusedByPolicy", 0);
    app.get(env_page(fx, &format!("/reviews/{id}")))
        .acting_as(&fx.viewer)
        .await
        .assert_inertia()
        .equals("detail.policy.decision.decidedBy", "policy")
        .equals("detail.policy.decision.outcome", "review")
        .equals("detail.policy.policy.revision", Value::Null)
        .has("detail.policy.reasons.0.code")
        .equals("detail.restore", Value::Null);

    // Under Open, a change saved records could not follow is refused before it queues.
    use_preset(&app, fx, "open").await;
    let (run, candidate) = build(&app, fx, &w.contract, "2.0.0", &required_notes("2.0.0")).await;
    let mut samples = fixtures();
    samples["records"]["inspections"][0]["body"]["notes"] = json!("Checked.");
    let offered = offer_with_fixtures(&app, fx, (run, &candidate), &w.catalog, samples).await;
    // The preview has nothing to bind; a client asking anyway is refused, and the denial recorded.
    ask(&app, &w.broker, "tenant-a", &offered, &digest(b"anything"))
        .await
        .assert_status(409);
    let denial = PublicationDecision::query()
        .filter(PublicationDecision::publication_request_id.is_null())
        .first()
        .await?
        .or_abort(500)?;

    app.get(app_page(fx, "/reviews"))
        .acting_as(&fx.viewer)
        .await
        .assert_inertia()
        .has_count("inbox.refusedByPolicy", 1)
        .equals("inbox.refusedByPolicy.0.id", denial.id.to_string().as_str())
        .equals("inbox.refusedByPolicy.0.version", "2.0.0")
        .equals("inbox.refusedByPolicy.0.outcome", "deny")
        .equals("inbox.refusedByPolicy.0.request", Value::Null)
        .has("inbox.refusedByPolicy.0.reasons.0")
        .equals(
            "inbox.refusedByPolicy.0.alternatives.0",
            "Make notes optional, or remove it.",
        );
    app.get(app_page(fx, "/activity?outcome=deny"))
        .acting_as(&fx.viewer)
        .await
        .assert_inertia()
        .has_count("activity", 1)
        .equals("activity.0.kind", "auto_refused")
        .equals("activity.0.decision.why.0.floor", "schema.breaking");
    app.get(env_page(fx, &format!("/decisions/{}", denial.id)))
        .acting_as(&fx.viewer)
        .await
        .assert_inertia()
        .equals("detail.reading.decision.outcome", "deny")
        .equals("detail.reading.reasons.0.code", "fact")
        .equals("detail.reading.reasons.0.floor", "schema.breaking");
    Ok(())
}

/// tenant-a publishes `offer` and the provider approves it through the API.
async fn published_and_approved(app: &Application, fx: &Fixture, broker: &str, offer: &str, artifact: &str) {
    let token = session(app, broker, "tenant-a").await;
    let package: Value = app
        .get(format!("/api/v1/studio/offers/{offer}/preview"))
        .token(&token)
        .await
        .json();
    let binding = package["binding"]["digest"].as_str().unwrap().to_owned();
    let token = session(app, broker, "tenant-a").await;
    let asked = app
        .post(format!("/api/v1/studio/offers/{offer}/publication"))
        .token(&token)
        .json(json!({ "bindingDigest": binding }))
        .await;
    let id = asked.json()["id"].as_str().unwrap().to_owned();
    app.post(fx.env_url(&format!("/publication-requests/{id}/approve")))
        .token(&fx.publisher_token)
        .json(json!({ "artifactDigest": artifact, "bindingDigest": binding }))
        .await
        .assert_ok();
}

#[laravel::test]
async fn a_restore_waits_as_a_restore_and_goes_stale_when_the_installation_moves(
    app: Application,
) -> laravel::Result<()> {
    let _disk = storage::fake("s3")?;
    let fx = fixture().await;
    let broker = broker(&fx, &["tenant-a"]).await;
    let (contract, _, first) = approved_artifact(&app, &fx, "1.0.0").await;
    install(&app, &fx, "tenant-a", &first).await.assert_ok();
    let (run, second) = build(&app, &fx, &contract, "1.1.0", &built_with_storage("1.1.0", 1)).await;
    let offered = offer(&app, &fx, run, &second).await;
    published_and_approved(&app, &fx, &broker, &offered, &second).await;

    let token = session(&app, &broker, "tenant-a").await;
    let asked = app
        .post(format!("/api/v1/studio/features/{FEATURE}/rollback"))
        .token(&token)
        .json(json!({ "targetArtifactDigest": first, "expectedArtifactDigest": second }))
        .await;
    asked
        .assert_created()
        .assert_json(json!({ "kind": "rollback", "state": "awaiting_approval" }));
    let id = asked.json()["id"].as_str().unwrap().to_owned();

    app.get(app_page(&fx, "/reviews"))
        .acting_as(&fx.viewer)
        .await
        .assert_inertia()
        .equals("inbox.waiting.0.id", id.as_str())
        .equals("inbox.waiting.0.kind", "rollback")
        .equals("inbox.waiting.0.origin", "restore")
        .equals("inbox.waiting.0.version", "1.0.0");
    app.get(app_page(&fx, ""))
        .acting_as(&fx.viewer)
        .await
        .assert_inertia()
        .equals("attention.0.kind", "review_waiting")
        .equals("attention.0.requestKind", "rollback");

    // Restoring exactly what it asked for is current, not stale for lack of an offer.
    let review = env_page(&fx, &format!("/reviews/{id}"));
    app.get(review.clone())
        .acting_as(&fx.viewer)
        .await
        .assert_inertia()
        .component("reviews/Show")
        .equals("detail.request.origin", "restore")
        .equals("detail.freshness.current", true)
        .has_count("detail.freshness.changed", 0)
        .equals("detail.restore.version", "1.0.0")
        .has("detail.restore.approvedAt");

    // The provider moves the installation: the restore no longer starts from what it asked.
    install(&app, &fx, "tenant-a", &first).await.assert_ok();
    app.get(review)
        .acting_as(&fx.viewer)
        .await
        .assert_inertia()
        .equals("detail.freshness.current", false)
        .equals("detail.freshness.changed.0", "base");
    Ok(())
}
