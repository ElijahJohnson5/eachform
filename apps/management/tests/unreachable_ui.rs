//! UI an installation can never show (DF-1), for a permission or for feature records it may
//! not use (DF-7c): warned about before installing (`installation-checks`) and listed for every
//! installation (`GET …/installations`), never refused.

mod support;

use laravel::storage;
use laravel::testing::TestResponse;
use laravel::testing::prelude::*;
use serde_json::Value;
use support::*;

async fn check(app: &Application, fx: &Fixture, artifact: &str, grants: &[&str]) -> TestResponse {
    check_records(app, fx, artifact, grants, &json!(["inspections"])).await
}

async fn check_records(
    app: &Application,
    fx: &Fixture,
    artifact: &str,
    grants: &[&str],
    collections: &Value,
) -> TestResponse {
    app.post(fx.env_url("/installation-checks"))
        .token(&fx.viewer_token)
        .json(json!({ "feature": FEATURE, "artifactDigest": artifact, "grants": grants, "collections": collections }))
        .await
}

async fn install_with(app: &Application, fx: &Fixture, artifact: &str, grants: &[&str]) {
    install_records(app, fx, artifact, grants, &json!(["inspections"])).await;
}

async fn install_records(app: &Application, fx: &Fixture, artifact: &str, grants: &[&str], collections: &Value) {
    app.put(fx.installation_url("tenant-a", ""))
        .token(&fx.publisher_token)
        .json(json!({ "artifactDigest": artifact, "grants": grants, "collections": collections }))
        .await
        .assert_successful();
}

#[laravel::test]
async fn checking_an_install_warns_about_a_panel_its_grants_never_show(app: Application) -> laravel::Result<()> {
    let _disk = storage::fake("s3")?;
    let fx = fixture().await;
    let (_, _, artifact) = approved_artifact(&app, &fx, "1.1.0").await;

    // The reference contract's job sidebar needs jobs.read, which the example feature requests.
    let response = check(&app, &fx, &artifact, &["inspections.write"]).await;
    response.assert_ok();
    let body = response.json();
    assert_eq!(body["feature"], json!(FEATURE));
    assert_eq!(body["artifactDigest"], json!(artifact));
    assert_eq!(
        body["warnings"],
        json!([{
            "code": "unreachable_ui",
            "feature": FEATURE,
            "kind": "slot",
            "id": "job.details.sidebar",
            "label": "job.details.sidebar",
            "navigation": false,
            "missing": [{ "permission": "jobs.read", "cause": "not_granted" }],
            "message": "Its panel in job.details.sidebar never shows: it needs jobs.read, which the installation does not grant.",
            "remedy": "Grant jobs.read."
        }])
    );

    let granted = check(&app, &fx, &artifact, &["jobs.read"]).await;
    granted.assert_ok();
    assert_eq!(granted.json()["warnings"], json!([]));

    check(&app, &fx, &digest(b"no such artifact"), &[])
        .await
        .assert_unprocessable();
    app.post(fx.env_url("/installation-checks"))
        .token(&fx.viewer_token)
        .json(json!({ "feature": "no-such-feature", "artifactDigest": artifact }))
        .await
        .assert_not_found();

    Ok(())
}

#[laravel::test]
async fn an_installation_that_never_shows_its_panel_is_installed_and_listed(app: Application) -> laravel::Result<()> {
    let _disk = storage::fake("s3")?;
    let fx = fixture().await;
    let (_, _, artifact) = approved_artifact(&app, &fx, "1.1.0").await;

    install_with(&app, &fx, &artifact, &["inspections.write"]).await;
    let listed = app.get(fx.env_url("/installations")).token(&fx.viewer_token).await;
    listed.assert_ok();
    let body = listed.json();
    assert_eq!(body["installations"].as_array().map(Vec::len), Some(1));
    let warnings = body["warnings"].as_array().cloned().unwrap_or_default();
    assert_eq!(warnings.len(), 1, "{warnings:?}");
    assert_eq!(warnings[0]["tenant"], json!("tenant-a"));
    assert_eq!(warnings[0]["id"], json!("job.details.sidebar"));
    assert_eq!(warnings[0]["remedy"], json!("Grant jobs.read."));

    install_with(&app, &fx, &artifact, &["jobs.read", "inspections.write"]).await;
    let listed = app.get(fx.env_url("/installations")).token(&fx.viewer_token).await;
    assert_eq!(listed.json()["warnings"], json!([]));

    Ok(())
}

#[laravel::test]
async fn the_consoles_feature_page_says_which_tenant_never_sees_the_panel(app: Application) -> laravel::Result<()> {
    let _disk = storage::fake("s3")?;
    let fx = fixture().await;
    let (_, _, artifact) = approved_artifact(&app, &fx, "1.1.0").await;
    install_with(&app, &fx, &artifact, &["inspections.write"]).await;
    let page = format!(
        "/orgs/{}/apps/{}/features/{FEATURE}",
        fx.organization.slug, fx.application.slug
    );

    app.get(&page)
        .acting_as(&fx.viewer)
        .await
        .assert_inertia()
        .component("features/Show")
        .equals("tenants.0.tenant.externalId", "tenant-a")
        .equals("tenants.0.unreachable.0.kind", "slot")
        .equals("tenants.0.unreachable.0.id", "job.details.sidebar")
        .equals("tenants.0.unreachable.0.missing.0.cause", "not_granted")
        .equals("tenants.0.unreachable.0.remedy", "Grant jobs.read.");

    install_with(&app, &fx, &artifact, &["jobs.read"]).await;
    app.get(&page)
        .acting_as(&fx.viewer)
        .await
        .assert_inertia()
        .equals("tenants.0.unreachable", json!([]));

    Ok(())
}

/// The DF-7b finding: without the records grant the runtime withholds the panel ("collection not
/// granted"), and the warning says so, with the grant to add.
#[laravel::test]
async fn a_panel_whose_records_are_not_granted_is_warned_about_before_and_after(
    app: Application,
) -> laravel::Result<()> {
    let _disk = storage::fake("s3")?;
    let fx = fixture().await;
    let (_, _, artifact) = approved_artifact(&app, &fx, "1.1.0").await;

    let response = check_records(&app, &fx, &artifact, &["jobs.read"], &json!([])).await;
    response.assert_ok();
    let body = response.json();
    assert_eq!(body["collections"], json!([]));
    let warnings = body["warnings"].as_array().cloned().unwrap_or_default();
    assert_eq!(warnings.len(), 1, "{warnings:?}");
    assert_eq!(warnings[0]["id"], json!("job.details.sidebar"));
    assert_eq!(warnings[0]["missing"], json!([]));
    assert_eq!(
        warnings[0]["records"],
        json!([{ "collection": "inspections", "collectionGranted": false, "operations": [], "granted": [] }])
    );
    assert_eq!(
        warnings[0]["message"],
        json!(
            "Its panel in job.details.sidebar never shows: it needs the inspections collection, which the installation does not grant."
        )
    );
    assert_eq!(warnings[0]["remedy"], json!("Grant the inspections collection."));

    // Operations must name a collection the check grants, as an install's do.
    app.post(fx.env_url("/installation-checks"))
        .token(&fx.viewer_token)
        .json(
            json!({ "feature": FEATURE, "artifactDigest": artifact, "grants": ["jobs.read"],
            "collectionOperations": { "inspections": ["read"] } }),
        )
        .await
        .assert_unprocessable();

    // Installed that way it still installs, and the warning is listed with its tenant.
    install_records(&app, &fx, &artifact, &["jobs.read"], &json!([])).await;
    let listed = app.get(fx.env_url("/installations")).token(&fx.viewer_token).await;
    let warnings = listed.json()["warnings"].as_array().cloned().unwrap_or_default();
    assert_eq!(warnings.len(), 1, "{warnings:?}");
    assert_eq!(warnings[0]["tenant"], json!("tenant-a"));
    assert_eq!(warnings[0]["records"][0]["collection"], json!("inspections"));

    install_records(&app, &fx, &artifact, &["jobs.read"], &json!(["inspections"])).await;
    let listed = app.get(fx.env_url("/installations")).token(&fx.viewer_token).await;
    assert_eq!(listed.json()["warnings"], json!([]));

    Ok(())
}
