//! The Console's two guard hooks (DF-7c, D4): `installation.install` and `publication.approve`
//! run inside the write's transaction, before it, for the API and the Console alike; a denial is
//! a 422 with the guard's reason, no decision a 503, and recovery paths never wait for a guard.
//! The fake runtime evaluates as `support/fake_guards.rs` scripts it.
#![allow(clippy::unwrap_used)]

mod support;

use app::models::{Artifact, DesiredState, Installation, PublicationRequest, PublicationState};
use laravel::storage;
use laravel::testing::TestResponse;
use laravel::testing::prelude::*;
use serde_json::Value;
use support::fake_guards::{self, Guard};
use support::policy::{declared_build, offer_with_catalog, publish, register_catalog};
use support::studio::broker;
use support::*;

const REASON: &str = "Finish the release checklist before installing.";

fn env_page(fx: &Fixture, rest: &str) -> String {
    format!(
        "/orgs/{}/apps/{}/environments/{}{rest}",
        fx.organization.slug, fx.application.slug, fx.environment.name
    )
}

/// The Console's install form, sent from the installations page.
async fn install_in_console(app: &Application, fx: &Fixture, artifact: &str) -> TestResponse {
    app.put(env_page(fx, &format!("/installations/tenant-a/{FEATURE}")))
        .acting_as(&fx.publisher)
        .from(&env_page(fx, "/installations"))
        .form([
            ("artifact_digest", artifact),
            ("grants[]", "jobs.read"),
            ("collections[]", "inspections"),
        ])
        .await
}

/// The Console's form showed `message` under the artifact after `response`.
async fn assert_form_error(app: &Application, fx: &Fixture, response: &TestResponse, message: &str) {
    response.assert_redirect_back_with_errors(&["artifact_digest"]);
    app.get(env_page(fx, "/installations"))
        .acting_as(&fx.publisher)
        .with_cookies_from(response)
        .await
        .assert_inertia()
        .equals("errors.artifact_digest", message);
}

#[laravel::test(app = console::with_features)]
async fn an_install_waits_for_the_guard_and_says_why_it_was_refused(app: Application) -> laravel::Result<()> {
    let _disk = storage::fake("s3")?;
    console::start().await;
    let fx = fixture().await;
    let (_, _, artifact) = approved_artifact(&app, &fx, "1.0.0").await;

    // Denied: the API's 422 and the Console's form say the guard's reason, nothing is installed.
    fake_guards::script(Guard::Deny(REASON));
    let api = install(&app, &fx, "tenant-a", &artifact).await;
    api.assert_status(422);
    let body = api.json();
    assert_eq!(body["message"], REASON);
    assert_eq!(body["code"], "guard_denied");
    assert_eq!(body["details"]["hook"], "installation.install");
    assert_eq!(body["details"]["reasons"][0]["message"], REASON);
    assert_eq!(body["details"]["reasons"][0]["feature"], "console-release-checklist");
    let console = install_in_console(&app, &fx, &artifact).await;
    assert_form_error(&app, &fx, &console, REASON).await;
    assert!(Installation::query().first().await?.is_none());

    // The guard saw the member's organization and role, and what was about to be installed.
    let seen = fake_guards::evaluated();
    assert_eq!(seen.len(), 2);
    assert_eq!(seen[0]["hook"], "installation.install");
    assert_eq!(seen[0]["context"]["tenantId"], fx.organization.id.to_string());
    assert_eq!(
        seen[0]["context"]["actor"],
        json!({ "id": fx.publisher.id.to_string(), "roles": ["publisher"] })
    );
    assert_eq!(
        seen[0]["input"],
        json!({
            "app": "fieldservice",
            "environment": "development",
            "tenant": "tenant-a",
            "feature": FEATURE,
            "version": "1.0.0",
            "grants": ["jobs.read"],
        })
    );
    assert_eq!(seen[1]["input"], seen[0]["input"]);

    // Allowed: installed. Saving it unchanged writes nothing, so asks nothing.
    fake_guards::script(Guard::Allow);
    install(&app, &fx, "tenant-a", &artifact).await.assert_ok();
    install(&app, &fx, "tenant-a", &artifact).await.assert_ok();
    assert_eq!(fake_guards::evaluated().len(), 3);
    Ok(())
}

#[laravel::test(app = console::with_features)]
async fn no_decision_blocks_an_install_like_a_denial(app: Application) -> laravel::Result<()> {
    let _disk = storage::fake("s3")?;
    console::start().await;
    let fx = fixture().await;
    let (_, _, artifact) = approved_artifact(&app, &fx, "1.0.0").await;

    // Down (a signed 503) and too slow (past the hook's 100 ms): 503, without an index to
    // prove there is no guard.
    for guard in [Guard::Down, Guard::Hang] {
        fake_guards::script(guard);
        let api = install(&app, &fx, "tenant-a", &artifact).await;
        api.assert_status(503);
        let body = api.json();
        assert_eq!(body["code"], "guard_unavailable", "{guard:?}");
        assert!(body["message"].as_str().unwrap().contains("could not be checked"));
        let console = install_in_console(&app, &fx, &artifact).await;
        assert_form_error(&app, &fx, &console, body["message"].as_str().unwrap()).await;
    }
    assert!(Installation::query().first().await?.is_none());
    Ok(())
}

#[laravel::test(app = console::with_features)]
async fn recovery_paths_never_wait_for_a_guard(app: Application) -> laravel::Result<()> {
    let _disk = storage::fake("s3")?;
    console::start().await;
    let fx = fixture().await;
    let (contract, _, first) = approved_artifact(&app, &fx, "1.0.0").await;
    let (run, second) = build_artifact(&app, &fx, &contract, "1.1.0").await;
    approve(&app, &fx, run, &second).await;
    install(&app, &fx, "tenant-a", &first).await.assert_ok();
    install(&app, &fx, "tenant-a", &second).await.assert_ok();
    let asked = fake_guards::evaluated().len();

    // A guard is installed and the runtime is down: installing is blocked...
    fake_guards::script(Guard::Down);
    install(&app, &fx, "tenant-b", &first).await.assert_status(503);
    // ...but rolling back, turning off and suspending a rollout go through, asking nothing.
    app.post(fx.installation_url("tenant-a", "/rollback"))
        .token(&fx.publisher_token)
        .json(json!({ "reason": "1.1.0 is the suspect" }))
        .await
        .assert_ok();
    app.post(fx.installation_url("tenant-a", "/disable"))
        .token(&fx.publisher_token)
        .json(json!({ "reason": "incident 7" }))
        .await
        .assert_ok();
    app.post(fx.env_url("/guard-rollouts"))
        .token(&fx.publisher_token)
        .json(json!({
            "tenant": "tenant-a",
            "hook": "job.beforeComplete",
            "state": "suspended",
            "generation": 7,
            "guards": [{ "feature": FEATURE, "artifact": first }],
        }))
        .await
        .assert_created();
    assert_eq!(fake_guards::evaluated().len(), asked + 1, "only the install asked");
    let installation = Installation::query().first().await?.or_abort(500)?;
    assert_eq!(Artifact::find_or_fail(installation.artifact_id).await?.digest, first);
    assert_eq!(installation.desired_state, DesiredState::Disabled);
    Ok(())
}

/// A declarative 1.0.0 installed for tenant-a and tenant-a's request for 1.1.0 waiting under
/// Review everything; returns the request id.
async fn waiting(app: &Application, fx: &Fixture) -> String {
    let broker = broker(fx, &["tenant-a", "tenant-b"]).await;
    let contract = activate_contract(app, fx).await;
    let (run, base) = declared_build(app, fx, &contract, "1.0.0").await;
    approve(app, fx, run, &base).await;
    install(app, fx, "tenant-a", &base).await.assert_ok();
    let catalog = register_catalog(app, fx, &contract).await;
    let (run, candidate) = declared_build(app, fx, &contract, "1.1.0").await;
    let offer = offer_with_catalog(app, fx, run, &candidate, &catalog).await;
    let (_, published) = publish(app, &broker, "tenant-a", &offer).await;
    published
        .assert_created()
        .assert_json(json!({ "state": "awaiting_approval" }));
    published.json()["id"].as_str().unwrap().to_owned()
}

async fn request(id: &str) -> PublicationRequest {
    PublicationRequest::query()
        .filter(PublicationRequest::id.eq(laravel::str::Uuid::parse_str(id).unwrap()))
        .first()
        .await
        .unwrap()
        .unwrap()
}

async fn state(id: &str) -> PublicationState {
    request(id).await.state
}

#[laravel::test(app = console::with_features)]
async fn an_approval_waits_for_the_guard_in_the_console_and_on_the_api(app: Application) -> laravel::Result<()> {
    let _disk = storage::fake("s3")?;
    console::start().await;
    let fx = fixture().await;
    let id = waiting(&app, &fx).await;
    let waiting = request(&id).await;
    let approval = json!({
        "artifact_digest": waiting.binding["artifact"],
        "binding_digest": waiting.binding_digest,
        "evidence": [],
    });
    let page = env_page(&fx, &format!("/reviews/{id}"));
    let reason = "A publisher signs off the release notes first.";

    // Denied: the reviewer reads the guard's reason where they approved; the API says the same.
    fake_guards::script(Guard::Deny(reason));
    let console = app
        .post(format!("{page}/approval"))
        .acting_as(&fx.publisher)
        .json(approval.clone())
        .await;
    console.assert_redirect_to(page.clone());
    let api = app
        .post(fx.env_url(&format!("/reviews/{id}/approve")))
        .token(&fx.publisher_token)
        .json(json!({}))
        .await;
    api.assert_status(422);
    let api = api.json();
    assert_eq!(api["message"], reason);
    assert_eq!(api["code"], "guard_denied");
    app.get(page.clone())
        .acting_as(&fx.publisher)
        .with_cookies_from(&console)
        .await
        .assert_inertia()
        .flash("decision.message", reason)
        .flash("decision.code", "guard_denied")
        .flash("decision.details.hook", "publication.approve")
        .flash("decision.details.reasons", api["details"]["reasons"].clone());
    assert_eq!(state(&id).await, PublicationState::AwaitingApproval);
    let seen = fake_guards::evaluated();
    let approvals: Vec<&Value> = seen.iter().filter(|e| e["hook"] == "publication.approve").collect();
    assert_eq!(approvals.len(), 2);
    assert_eq!(
        approvals[0]["input"],
        json!({
            "app": "fieldservice",
            "environment": "development",
            "review": id,
            "tenant": "tenant-a",
            "feature": FEATURE,
            "version": "1.1.0",
        })
    );

    // Down: 503 on the API, the same words in the Console.
    fake_guards::script(Guard::Down);
    let api = app
        .post(fx.env_url(&format!("/reviews/{id}/approve")))
        .token(&fx.publisher_token)
        .json(json!({}))
        .await;
    api.assert_status(503);
    assert_eq!(api.json()["code"], "guard_unavailable");
    assert_eq!(state(&id).await, PublicationState::AwaitingApproval);

    // Allowed: approved. Installing the approved revision is the approval's own write, so the
    // install hook does not ask again.
    fake_guards::script(Guard::Allow);
    let asked = fake_guards::evaluated().len();
    app.post(fx.env_url(&format!("/reviews/{id}/approve")))
        .token(&fx.publisher_token)
        .json(json!({}))
        .await
        .assert_ok();
    assert_eq!(state(&id).await, PublicationState::Approved);
    let after = fake_guards::evaluated();
    assert_eq!(after.len(), asked + 1);
    assert_eq!(after[asked]["hook"], "publication.approve");
    Ok(())
}
