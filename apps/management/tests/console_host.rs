//! The Console as an Eachform host (DF-7a): the Laravel adapter of `eachform-server` on
//! `/api/eachform/{*rest}`, against a real loopback fake runtime that checks every request
//! signature and MACs its answers (`support/fake_runtime.rs`).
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
            ("EACHFORM_CONSOLE_FEATURES", "on".to_owned()),
            ("EACHFORM_CONSOLE_RUNTIME_URL", url),
            ("EACHFORM_CONSOLE_RUNTIME_KEY_ID", fake_runtime::KEY_ID.to_owned()),
            ("EACHFORM_CONSOLE_RUNTIME_SECRET", fake_runtime::secret_hex()),
            ("EACHFORM_STORAGE_DATABASE_URL", support::storage::url()),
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
    json!({ "slot": "feature.details.sidebar", "slotContext": { "app": "fieldservice", "feature": feature } })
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
    // Another organization's member, an organization that does not exist and no organization
    // at all: the same 404, byte for byte.
    let other = post(&app, &slots_url(&acme), Some(&outsider), &slot_body("billing")).await;
    let missing = post(
        &app,
        "/api/eachform/orgs/nowhere/slots",
        Some(&member),
        &slot_body("billing"),
    )
    .await;
    let none = post(&app, "/api/eachform/slots", Some(&member), &slot_body("billing")).await;
    for response in [&other, &missing, &none] {
        response.assert_status(404);
        assert_eq!(response.text(), other.text());
        assert_eq!(response.header("content-type"), other.header("content-type"));
    }
    assert_eq!(error_of(&other), "not_found");
    // A tenant or actor in the body is refused, not used.
    let forged = json!({
        "slot": "feature.details.sidebar",
        "slotContext": { "app": "fieldservice", "feature": "billing" },
        "tenantId": globex.id,
    });
    post(&app, &slots_url(&acme), Some(&member), &forged)
        .await
        .assert_status(400);
    let in_context = json!({
        "slot": "feature.details.sidebar",
        "slotContext": { "app": "fieldservice", "feature": "billing", "tenantId": globex.id },
    });
    post(&app, &slots_url(&acme), Some(&member), &in_context)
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

    // No CSRF header (a cross-site form cannot send one), a foreign origin, cross-site fetch
    // metadata: refused before anything else, for a member and an outsider alike.
    let response = app
        .post(&url)
        .acting_as(&owner)
        .header("content-type", "application/json")
        .body(body.clone())
        .await;
    response.assert_status(403);
    let response = app
        .post(&url)
        .acting_as(&owner)
        .header("x-eachform-request", "1")
        .header("origin", "http://evil.test")
        .header("content-type", "application/json")
        .body(body.clone())
        .await;
    response.assert_status(403);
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
    // Over 16 KiB.
    let huge =
        json!({ "slot": "feature.details.sidebar", "slotContext": { "app": "x".repeat(20_000), "feature": "f" } });
    post(&app, &url, Some(&owner), &huge).await.assert_status(413);
    // Unknown slot, a context that does not fit the slot, a route the SDK does not serve, a malformed submit.
    let unknown = json!({ "slot": "nowhere.sidebar", "slotContext": {} });
    post(&app, &url, Some(&owner), &unknown).await.assert_status(404);
    let bad = json!({ "slot": "feature.details.sidebar", "slotContext": { "job": "1" } });
    post(&app, &url, Some(&owner), &bad).await.assert_status(400);
    let other = format!("/api/eachform/orgs/{}/nowhere", acme.slug);
    post(&app, &other, Some(&owner), &slot_body("billing"))
        .await
        .assert_status(404);
    // The SDK serves submit since DF-5: a slot's body there is malformed, and nothing reaches the runtime.
    let submit = format!("/api/eachform/orgs/{}/submit", acme.slug);
    post(&app, &submit, Some(&owner), &slot_body("billing"))
        .await
        .assert_status(400);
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
}

#[laravel::test(app = with_features)]
async fn panels_read_the_tenants_own_data_and_nothing_else(app: Application) {
    fake_runtime::serve();
    let fx = support::fixture().await;
    let globex = support::fixture_named("globex", "billing").await;

    // A panel reading the organization's applications gets acme's, not globex's.
    let reads = |feature: &str, app: &str| json!({ "slot": "feature.details.sidebar", "slotContext": { "app": app, "feature": feature } });
    let url = slots_url(&fx.organization);
    let response = post(&app, &url, Some(&fx.viewer), &reads("reads-apps-list", "fieldservice")).await;
    response.assert_ok();
    let body = response.json();
    assert_eq!(
        body["panels"][0]["data"]["rows"],
        json!({ "items": [{ "slug": "fieldservice", "name": fx.application.name }] })
    );
    // The environments of acme's own app...
    let response = post(
        &app,
        &url,
        Some(&fx.viewer),
        &reads("reads-environments-list", "fieldservice"),
    )
    .await;
    assert_eq!(
        response.json()["panels"][0]["data"]["rows"]["items"][0]["name"],
        "development"
    );
    // ...but globex's app is not found from acme: the panel is dropped, the page keeps its default.
    let response = post(
        &app,
        &url,
        Some(&fx.viewer),
        &reads("reads-environments-list", "billing"),
    )
    .await;
    response.assert_ok();
    assert_eq!(response.json(), json!({ "panels": [] }));
    // Members by name and role, never their emails.
    let response = post(
        &app,
        &url,
        Some(&fx.viewer),
        &reads("reads-members-list", "fieldservice"),
    )
    .await;
    let members = response.json()["panels"][0]["data"]["rows"]["items"].clone();
    assert_eq!(members.as_array().map(Vec::len), Some(4));
    assert!(!members.to_string().contains('@'));
    for user in [&globex.owner, &globex.viewer] {
        assert!(
            !members.to_string().contains(&user.name),
            "no other organization's members"
        );
    }
    // A resource the contract does not offer is dropped too.
    let response = post(
        &app,
        &url,
        Some(&fx.viewer),
        &reads("reads-features-get", "fieldservice"),
    )
    .await;
    assert_eq!(response.json(), json!({ "panels": [] }));
}

#[laravel::test(app = with_features)]
async fn doctor_finds_the_route_at_the_base_path(app: Application) {
    // `eachform doctor` sends a plain GET to {basePath}/slots and expects the SDK's 405.
    let response = app
        .get("/api/eachform/slots")
        .header("accept", "application/json")
        .await;
    response.assert_status(405);
    assert_eq!(response.header("allow"), Some("POST"));
}

const FEATURE_PAGE: &str = "/orgs/acme/apps/fieldservice/features/installation-compliance";

#[laravel::test(app = with_features)]
async fn organization_pages_name_the_slot_route_when_features_are_on(app: Application) {
    fake_runtime::serve();
    let fx = support::fixture().await;
    support::push_draft(&app, &fx, "1.0.0").await;
    app.get(FEATURE_PAGE)
        .acting_as(&fx.viewer)
        .await
        .assert_inertia()
        .component("features/Show")
        .equals("eachform.slotEndpoint", "/api/eachform/orgs/acme/slots")
        .equals("eachform.pageEndpoint", "/api/eachform/orgs/acme/pages")
        .equals("eachform.pageSubmitEndpoint", "/api/eachform/orgs/acme/page-submit")
        .equals("eachform.pageBase", "/orgs/acme/custom")
        .equals("eachform.menu.menu", "console.main");
    app.get("/dashboard")
        .acting_as(&fx.viewer)
        .await
        .assert_inertia()
        .equals("eachform", Value::Null);
}
