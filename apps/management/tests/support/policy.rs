//! Publish policy helpers (ADR-0027): a registered capability catalog, the environment's policy
//! set through the API, declarative (guard-free) revisions offered with that catalog, and a
//! tenant publishing what it previewed.

use laravel::str::Uuid;
use laravel::testing::TestResponse;
use serde_json::Value;

use super::studio::{build, declared, fixtures, session};
use super::*;

pub const CATALOG_FIXTURE: &str = include_str!("../../../../protocol/fixtures/change-facts/catalog.json");

/// Registers the reference catalog, re-derived for this fixture and `contract`, through the API;
/// returns its digest.
pub async fn register_catalog(app: &Application, fx: &Fixture, contract: &str) -> String {
    let mut catalog: Value = serde_json::from_str(CATALOG_FIXTURE).unwrap();
    catalog["appId"] = json!(fx.application.slug);
    catalog["environment"] = json!(fx.environment.name);
    catalog["contract"] = json!(contract);
    let response = app
        .post(fx.env_url("/catalogs"))
        .token(&fx.engineer_token)
        .json(catalog.clone())
        .await;
    response.assert_created();
    assert_eq!(response.json()["digest"], json!(digest(&canonical(&catalog))));
    response.json()["digest"].as_str().unwrap().to_owned()
}

/// A built-in preset document, as the API serves it.
pub async fn preset(app: &Application, fx: &Fixture, name: &str) -> Value {
    let response = app
        .get(fx.env_url("/publish-policy/presets"))
        .token(&fx.viewer_token)
        .await;
    response.assert_ok();
    response.json()[name].clone()
}

/// Sets the environment's policy as the publisher.
pub async fn set_policy(app: &Application, fx: &Fixture, policy: &Value) -> TestResponse {
    app.put(fx.env_url("/publish-policy"))
        .token(&fx.publisher_token)
        .json(policy.clone())
        .await
}

/// Sets a built-in preset as the environment's policy.
pub async fn use_preset(app: &Application, fx: &Fixture, name: &str) {
    let policy = preset(app, fx, name).await;
    set_policy(app, fx, &policy).await.assert_created();
}

/// Builds a declarative revision (no guard module) of the example feature; `(run, artifact)`.
pub async fn declared_build(app: &Application, fx: &Fixture, contract: &str, version: &str) -> (Uuid, String) {
    build(app, fx, contract, version, &declared(version).0).await
}

/// Offers a built revision to the environment's Studio tenants with the catalog it was planned
/// against; returns the offer id.
pub async fn offer_with_catalog(app: &Application, fx: &Fixture, run: Uuid, artifact: &str, catalog: &str) -> String {
    offer_with_fixtures(app, fx, (run, artifact), catalog, fixtures()).await
}

/// [`offer_with_catalog`] with the given preview fixtures.
pub async fn offer_with_fixtures(
    app: &Application,
    fx: &Fixture,
    (run, artifact): (Uuid, &str),
    catalog: &str,
    fixtures: Value,
) -> String {
    let response = app
        .post(fx.env_url("/studio-offers"))
        .token(&fx.engineer_token)
        .json(json!({ "buildId": run, "artifactDigest": artifact, "fixtures": fixtures, "catalogDigest": catalog }))
        .await;
    response.assert_created();
    response.json()["id"].as_str().unwrap().to_owned()
}

/// The tenant's preview of an offer.
pub async fn preview(app: &Application, broker: &str, tenant: &str, offer: &str) -> Value {
    let token = session(app, broker, tenant).await;
    let response = app
        .get(format!("/api/v1/studio/offers/{offer}/preview"))
        .token(&token)
        .await;
    response.assert_ok();
    response.json()
}

/// The tenant publishes `offer` bound to `binding`.
pub async fn ask(app: &Application, broker: &str, tenant: &str, offer: &str, binding: &str) -> TestResponse {
    let token = session(app, broker, tenant).await;
    app.post(format!("/api/v1/studio/offers/{offer}/publication"))
        .token(&token)
        .json(json!({ "bindingDigest": binding }))
        .await
}

/// The tenant publishes what it previewed; returns the preview and the response.
pub async fn publish(app: &Application, broker: &str, tenant: &str, offer: &str) -> (Value, TestResponse) {
    let preview = preview(app, broker, tenant, offer).await;
    let binding = preview["binding"]["digest"].as_str().unwrap_or_default().to_owned();
    let response = ask(app, broker, tenant, offer, &binding).await;
    (preview, response)
}

/// What Studio shows the tenant of a publication.
pub async fn shown(app: &Application, broker: &str, tenant: &str, id: &str) -> Value {
    let token = session(app, broker, tenant).await;
    let response = app.get(format!("/api/v1/studio/publications/{id}")).token(&token).await;
    response.assert_ok();
    response.json()
}
