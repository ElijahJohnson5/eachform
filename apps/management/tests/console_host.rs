//! The Console as an Eachform host (DF-1 spike): the catch-all route `POST
//! /api/eachform/orgs/{org}/{*rest}` against a real loopback fake runtime that checks every
//! request signature and MACs its answers (`support/fake_runtime.rs`).
#![allow(clippy::unwrap_used)]

mod support;

use app::models::{Organization, Role, User};
use laravel::model::create;
use laravel::testing::TestResponse;
use laravel::testing::prelude::*;
use serde_json::Value;
use support::fake_runtime;
use support::user;

/// The test app with features on, pointed at the fake runtime.
fn with_features() -> Application {
    let url = fake_runtime::bind();
    app::testing::configure()
        .with_envs([
            ("EACHFORM_CONSOLE_FEATURES", "true".to_owned()),
            ("EACHFORM_CONSOLE_RUNTIME_URL", url),
            ("EACHFORM_CONSOLE_RUNTIME_KEY_ID", fake_runtime::KEY_ID.to_owned()),
            ("EACHFORM_CONSOLE_RUNTIME_SECRET", fake_runtime::secret_hex()),
            ("EACHFORM_CONSOLE_RUNTIME_TIMEOUT_MS", "500".to_owned()),
        ])
        .create()
}

async fn organization(slug: &str) -> Organization {
    create!(Organization { name: slug, slug }).await.unwrap()
}

fn slots_url(organization: &Organization) -> String {
    format!("/api/eachform/orgs/{}/slots", organization.slug)
}

fn slot_body(feature: &str) -> Value {
    json!({ "slot": "feature.details.sidebar", "slotContext": { "feature": feature } })
}

/// A same-origin browser post, as `@eachform/react` sends it.
async fn post(app: &Application, url: &str, as_user: Option<&User>, body: &Value) -> TestResponse {
    let origin = laravel::config().app.url.clone();
    let mut request = app
        .post(url)
        .header("x-eachform-request", "1")
        .header("origin", origin.as_str())
        .header("accept", "application/json")
        .header("content-type", "application/json")
        .body(serde_json::to_vec(body).unwrap());
    if let Some(user) = as_user {
        request = request.acting_as(user);
    }
    request.await
}

fn error_of(response: &TestResponse) -> String {
    response.json()["error"].as_str().unwrap_or_default().to_owned()
}

#[laravel::test(app = with_features)]
async fn a_member_gets_the_panels_installed_for_their_organization(app: Application) {
    fake_runtime::serve();
    let acme = organization("acme").await;
    let engineer = user(&acme, Role::Engineer).await;

    let response = post(&app, &slots_url(&acme), Some(&engineer), &slot_body("billing")).await;
    response.assert_ok();
    let body = response.json();
    let panels = body["panels"].as_array().unwrap();
    assert_eq!(panels.len(), 1);
    assert_eq!(panels[0]["feature"], "console-release-checklist");
    assert_eq!(panels[0]["tree"]["root"]["value"], "Release checklist");
    assert_eq!(panels[0]["data"], json!({}));
    assert_eq!(response.header("cache-control"), Some("no-store"));

    // The runtime saw the session's organization and member, never anything from the browser.
    let sent = fake_runtime::received();
    assert_eq!(sent.len(), 1);
    let context = &sent[0]["context"];
    assert_eq!(context["appId"], "console");
    assert_eq!(context["environment"], "development");
    assert_eq!(context["tenantId"], acme.id.to_string());
    assert_eq!(
        context["actor"],
        json!({ "id": engineer.id.to_string(), "roles": ["engineer"] })
    );
    assert_eq!(sent[0]["slot"], "feature.details.sidebar");
    assert_eq!(sent[0]["slotVersion"], "1.0.0");
}

#[laravel::test(app = with_features)]
async fn identity_comes_only_from_the_session(app: Application) {
    fake_runtime::serve();
    let acme = organization("acme").await;
    let globex = organization("globex").await;
    let member = user(&acme, Role::Viewer).await;
    let outsider = user(&globex, Role::Owner).await;

    // A guest: JSON 401, not a login redirect.
    let guest = post(&app, &slots_url(&acme), None, &slot_body("billing")).await;
    guest.assert_status(401);
    assert_eq!(error_of(&guest), "unauthenticated");
    // Another organization's member: the uniform 404, for an organization that exists...
    let other = post(&app, &slots_url(&acme), Some(&outsider), &slot_body("billing")).await;
    other.assert_status(404);
    assert_eq!(error_of(&other), "not_found");
    // ...and one that does not.
    let missing = post(
        &app,
        "/api/eachform/orgs/nowhere/slots",
        Some(&member),
        &slot_body("billing"),
    )
    .await;
    missing.assert_status(404);
    // A tenant or actor in the body is refused, not used.
    let forged =
        json!({ "slot": "feature.details.sidebar", "slotContext": { "feature": "billing" }, "tenantId": globex.id });
    post(&app, &slots_url(&acme), Some(&member), &forged)
        .await
        .assert_status(400);
    assert!(fake_runtime::received().is_empty());
}

#[laravel::test(app = with_features)]
async fn browser_checks_come_before_anything_else(app: Application) {
    fake_runtime::serve();
    let acme = organization("acme").await;
    let owner = user(&acme, Role::Owner).await;
    let url = slots_url(&acme);
    let body = serde_json::to_vec(&slot_body("billing")).unwrap();

    // No CSRF header (a cross-site form cannot send one).
    let response = app
        .post(&url)
        .acting_as(&owner)
        .header("content-type", "application/json")
        .body(body.clone())
        .await;
    response.assert_status(403);
    // A foreign origin.
    let response = app
        .post(&url)
        .acting_as(&owner)
        .header("x-eachform-request", "1")
        .header("origin", "http://evil.test")
        .header("content-type", "application/json")
        .body(body.clone())
        .await;
    response.assert_status(403);
    // Cross-site fetch metadata.
    let response = app
        .post(&url)
        .acting_as(&owner)
        .header("x-eachform-request", "1")
        .header("sec-fetch-site", "cross-site")
        .header("content-type", "application/json")
        .body(body.clone())
        .await;
    response.assert_status(403);
    // Not JSON.
    let response = app
        .post(&url)
        .acting_as(&owner)
        .header("x-eachform-request", "1")
        .header("content-type", "text/plain")
        .body(body)
        .await;
    response.assert_status(415);
    // Too large.
    let huge = json!({ "slot": "feature.details.sidebar", "slotContext": { "feature": "x".repeat(20_000) } });
    post(&app, &url, Some(&owner), &huge).await.assert_status(413);
    // Unknown slot, bad context, unknown host route.
    let unknown = json!({ "slot": "nowhere.sidebar", "slotContext": {} });
    post(&app, &url, Some(&owner), &unknown).await.assert_status(404);
    let bad = json!({ "slot": "feature.details.sidebar", "slotContext": { "job": "1" } });
    post(&app, &url, Some(&owner), &bad).await.assert_status(400);
    let other = format!("/api/eachform/orgs/{}/submit", acme.slug);
    post(&app, &other, Some(&owner), &slot_body("billing"))
        .await
        .assert_status(404);
    assert!(fake_runtime::received().is_empty());
}

#[laravel::test(app = with_features)]
async fn every_runtime_failure_renders_the_default(app: Application) {
    fake_runtime::serve();
    let acme = organization("acme").await;
    let owner = user(&acme, Role::Owner).await;

    for hint in ["bad-mac", "server-error", "wrong-trace", "hang"] {
        let response = post(&app, &slots_url(&acme), Some(&owner), &slot_body(hint)).await;
        response.assert_status(503);
        let body = response.json();
        assert_eq!(body["error"], "unavailable", "{hint}");
        assert_eq!(body["diagnosticId"].as_str().map(str::len), Some(32), "{hint}");
        assert_eq!(
            body.as_object().map(serde_json::Map::len),
            Some(2),
            "{hint}: nothing else leaks"
        );
    }
    // Each of them reached the runtime with a valid signature: the refusals are the Console's.
    assert_eq!(fake_runtime::received().len(), 4);
    // A panel that needs host data the Console does not serve yet is dropped, not half-rendered.
    let response = post(&app, &slots_url(&acme), Some(&owner), &slot_body("needs-data")).await;
    response.assert_ok();
    let body = response.json();
    assert_eq!(body, json!({ "panels": [] }));
}

#[laravel::test]
async fn without_the_flag_the_route_does_not_exist(app: Application) {
    let acme = organization("acme").await;
    let owner = user(&acme, Role::Owner).await;
    post(&app, &slots_url(&acme), Some(&owner), &slot_body("billing"))
        .await
        .assert_status(404);
}

const FEATURE_PAGE: &str = "/orgs/acme/apps/fieldservice/features/installation-compliance";

#[laravel::test(app = with_features)]
async fn the_feature_page_names_the_slot_route_when_features_are_on(app: Application) {
    let fx = support::fixture().await;
    support::push_draft(&app, &fx, "1.0.0").await;
    app.get(FEATURE_PAGE)
        .acting_as(&fx.viewer)
        .await
        .assert_inertia()
        .component("features/Show")
        .equals("eachform.slotEndpoint", "/api/eachform/orgs/acme/slots");
}

#[laravel::test]
async fn the_feature_page_has_no_slot_route_when_features_are_off(app: Application) {
    let fx = support::fixture().await;
    support::push_draft(&app, &fx, "1.0.0").await;
    app.get(FEATURE_PAGE)
        .acting_as(&fx.viewer)
        .await
        .assert_inertia()
        .component("features/Show")
        .equals("eachform", Value::Null);
}
