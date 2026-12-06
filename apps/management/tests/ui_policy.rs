//! The Console's publish policy page (ADR-0027): every member reads the policy, its revisions
//! and whether automatic publishing can work; publishers and owners save edits as new revisions
//! through the same checks as the API; a draft is simulated over recorded decisions before it is
//! saved; another organization finds nothing.

#![allow(clippy::unwrap_used)]

mod support;

use laravel::storage;
use laravel::testing::TestResponse;
use laravel::testing::prelude::*;
use serde_json::Value;
use support::policy::{declared_build, offer_with_catalog, preset, publish, register_catalog, use_preset};
use support::studio::broker;
use support::*;

fn env_page(fx: &Fixture, rest: &str) -> String {
    format!(
        "/orgs/{}/apps/{}/environments/{}{rest}",
        fx.organization.slug, fx.application.slug, fx.environment.name
    )
}

fn overview(fx: &Fixture) -> String {
    format!("/orgs/{}/apps/{}", fx.organization.slug, fx.application.slug)
}

async fn put_policy(app: &Application, fx: &Fixture, user: &app::models::User, policy: &Value) -> TestResponse {
    app.put(env_page(fx, "/policy"))
        .acting_as(user)
        .from(&env_page(fx, "/policy"))
        .header("content-type", "application/json")
        .body(serde_json::to_vec(policy).unwrap())
        .await
}

#[laravel::test]
async fn every_member_reads_the_policy_and_only_publishers_save_it(app: Application) -> laravel::Result<()> {
    let _disk = storage::fake("s3")?;
    let fx = fixture().await;
    let contract = activate_contract(&app, &fx).await;
    register_catalog(&app, &fx, &contract).await;

    app.get(env_page(&fx, "/policy"))
        .acting_as(&fx.viewer)
        .await
        .assert_inertia()
        .component("policy/Show")
        .equals("org.can.approve", false)
        .equals("page.current.revision", Value::Null)
        .equals("page.current.policy.preset", "review-everything")
        .has_count("page.presets", 3)
        .equals("page.presets.recommended.default", "review")
        .has_count("page.actions", 2)
        .equals("page.actions.0.name", "jobs.addInternalNote")
        .has("page.actions.0.description")
        .has("page.readiness.catalog.digest")
        .equals("page.readiness.permits", false)
        .has_count("page.revisions", 0);

    let recommended = preset(&app, &fx, "recommended").await;
    for user in [&fx.viewer, &fx.engineer] {
        let refused = put_policy(&app, &fx, user, &recommended).await;
        assert_eq!(refused.error().map(|error| error.status().as_u16()), Some(403));
    }
    let mut allowed = recommended.clone();
    // The rule for actions tenants may use without review, wherever the preset puts it.
    let actions = allowed["rules"]
        .as_array()
        .and_then(|rules| rules.iter().position(|rule| rule["when"].get("action").is_some()))
        .expect("Recommended has a rule for actions");
    allowed["rules"][actions]["when"]["action"] = json!(["jobs.addInternalNote"]);
    let saved = put_policy(&app, &fx, &fx.publisher, &allowed).await;
    saved.assert_redirect_to(env_page(&fx, "/policy"));
    app.get(env_page(&fx, "/policy"))
        .acting_as(&fx.publisher)
        .with_cookies_from(&saved)
        .await
        .assert_inertia()
        .flash(
            "toast",
            "Saved as revision 1. New requests in development are decided under it.",
        )
        .equals("org.can.approve", true)
        .equals("page.current.revision", 1)
        .equals("page.current.policy.preset", "recommended")
        .equals(
            format!("page.current.policy.rules.{actions}.when.action.0").as_str(),
            "jobs.addInternalNote",
        )
        .equals("page.readiness.permits", true)
        .has_count("page.revisions", 1)
        .equals("page.revisions.0.author", fx.publisher.name.as_str())
        .equals("page.revisions.0.preset", "recommended");

    // The same document again is no new revision; one the protocol refuses is a form error.
    let again = put_policy(&app, &fx, &fx.publisher, &allowed).await;
    app.get(env_page(&fx, "/policy"))
        .acting_as(&fx.publisher)
        .with_cookies_from(&again)
        .await
        .assert_inertia()
        .flash("toast", "Nothing changed: this is already the current policy.")
        .has_count("page.revisions", 1);
    let mut loosened = allowed.clone();
    loosened["floors"]["guard"] = json!("permit");
    put_policy(&app, &fx, &fx.owner, &loosened)
        .await
        .assert_redirect_back_with_errors(&["policy"]);
    app.get(env_page(&fx, "/policy"))
        .acting_as(&fx.owner)
        .await
        .assert_inertia()
        .has_count("page.revisions", 1);
    Ok(())
}

#[laravel::test]
async fn a_policy_that_cannot_work_without_a_catalog_says_so(app: Application) -> laravel::Result<()> {
    let _disk = storage::fake("s3")?;
    let fx = fixture().await;
    let contract = activate_contract(&app, &fx).await;

    // Reviewing everything needs no catalog: a note on the page, nothing on the overview.
    app.get(env_page(&fx, "/policy"))
        .acting_as(&fx.viewer)
        .await
        .assert_inertia()
        .equals("page.readiness.contract", contract.as_str())
        .equals("page.readiness.catalog", Value::Null)
        .equals("page.readiness.permits", false);
    app.get(overview(&fx))
        .acting_as(&fx.viewer)
        .await
        .assert_inertia()
        .has_count("attention", 0);

    // A policy that publishes something on its own can't until a catalog is registered.
    use_preset(&app, &fx, "recommended").await;
    app.get(env_page(&fx, "/policy"))
        .acting_as(&fx.viewer)
        .await
        .assert_inertia()
        .equals("page.readiness.permits", true)
        .equals("page.readiness.catalog", Value::Null)
        .has_count("page.actions", 0);
    app.get(overview(&fx))
        .acting_as(&fx.viewer)
        .await
        .assert_inertia()
        .has_count("attention", 1)
        .equals("attention.0.kind", "policy_not_ready")
        .equals("attention.0.environment", "development");

    register_catalog(&app, &fx, &contract).await;
    app.get(overview(&fx))
        .acting_as(&fx.viewer)
        .await
        .assert_inertia()
        .has_count("attention", 0);
    Ok(())
}

#[laravel::test]
async fn a_draft_is_simulated_over_recorded_decisions_before_saving(app: Application) -> laravel::Result<()> {
    let _disk = storage::fake("s3")?;
    let fx = fixture().await;
    let broker = broker(&fx, &["tenant-a"]).await;
    let contract = activate_contract(&app, &fx).await;
    let (run, base) = declared_build(&app, &fx, &contract, "1.0.0").await;
    approve(&app, &fx, run, &base).await;
    install(&app, &fx, "tenant-a", &base).await.assert_ok();
    let catalog = register_catalog(&app, &fx, &contract).await;
    let (run, candidate) = declared_build(&app, &fx, &contract, "1.1.0").await;
    let offered = offer_with_catalog(&app, &fx, run, &candidate, &catalog).await;
    let (_, published) = publish(&app, &broker, "tenant-a", &offered).await;
    published
        .assert_created()
        .assert_json(json!({ "state": "awaiting_approval" }));

    // Any member may simulate; nothing is stored.
    let open = preset(&app, &fx, "open").await;
    let simulated = app
        .post(env_page(&fx, "/policy/simulation"))
        .acting_as(&fx.viewer)
        .from(&env_page(&fx, "/policy"))
        .header("content-type", "application/json")
        .body(serde_json::to_vec(&open)?)
        .await;
    simulated.assert_redirect_to(env_page(&fx, "/policy"));
    app.get(env_page(&fx, "/policy"))
        .acting_as(&fx.viewer)
        .with_cookies_from(&simulated)
        .await
        .assert_inertia()
        .flash("simulation.considered", 1)
        .flash("simulation.permit", 1)
        .flash("simulation.review", 0)
        .flash("simulation.deny", 0)
        .flash("simulation.changed.0.recorded", "review")
        .flash("simulation.changed.0.simulated", "permit")
        .flash("simulation.changed.0.tenant.externalId", "tenant-a")
        .flash("simulation.changed.0.version", "1.1.0")
        .equals("page.current.policy.preset", "review-everything")
        .has_count("page.revisions", 0);

    // The same draft as the current policy changes no outcome.
    let review_everything = preset(&app, &fx, "review-everything").await;
    let unchanged = app
        .post(env_page(&fx, "/policy/simulation"))
        .acting_as(&fx.viewer)
        .header("content-type", "application/json")
        .body(serde_json::to_vec(&review_everything)?)
        .await;
    app.get(env_page(&fx, "/policy"))
        .acting_as(&fx.viewer)
        .with_cookies_from(&unchanged)
        .await
        .assert_inertia()
        .flash("simulation.review", 1)
        .missing_flash("simulation.changed.0");

    // A draft the protocol refuses is a form error.
    let mut broken = open.clone();
    broken["default"] = json!("maybe");
    app.post(env_page(&fx, "/policy/simulation"))
        .acting_as(&fx.viewer)
        .from(&env_page(&fx, "/policy"))
        .header("content-type", "application/json")
        .body(serde_json::to_vec(&broken)?)
        .await
        .assert_redirect_back_with_errors(&["policy"]);
    Ok(())
}

#[laravel::test]
async fn another_organization_finds_no_policy_page(app: Application) -> laravel::Result<()> {
    let _disk = storage::fake("s3")?;
    let fx = fixture().await;
    activate_contract(&app, &fx).await;
    let other = fixture_named("globex", "otherapp").await;
    app.get(env_page(&fx, "/policy"))
        .acting_as(&other.owner)
        .await
        .assert_not_found();
    let recommended = preset(&app, &fx, "recommended").await;
    let refused = put_policy(&app, &fx, &other.owner, &recommended).await;
    assert_eq!(refused.error().map(|error| error.status().as_u16()), Some(404));
    // An environment that doesn't exist is not found either.
    app.get(env_page(&fx, "/policy").replace("development", "nowhere"))
        .acting_as(&fx.owner)
        .await
        .assert_not_found();
    Ok(())
}
