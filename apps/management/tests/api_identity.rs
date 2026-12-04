//! `GET /api/v1/me`, `GET …/environments/{env}/installations` and the API's 404 bodies, which
//! name the missing kind of resource without telling another organization's apart from none.

mod support;

use laravel::storage;
use laravel::testing::prelude::*;
use support::*;

#[laravel::test]
async fn me_describes_the_token_without_secrets(app: Application) -> laravel::Result<()> {
    let fx = fixture().await;

    let me: serde_json::Value = app.get("/api/v1/me").token(&fx.engineer_token).await.assert_ok().json();
    assert_eq!(me["kind"], "user_token");
    assert_eq!(me["user"]["email"], fx.engineer.email.as_str());
    assert_eq!(me["organization"]["slug"], fx.organization.slug.as_str());
    assert_eq!(me["role"], "engineer");
    assert!(me["credential"]["scopes"].as_array().is_some_and(|s| !s.is_empty()));
    let text = me.to_string();
    assert!(!text.contains(&fx.engineer_token) && !text.contains("token_hash") && !text.contains("tokenHash"));

    let runtime: serde_json::Value = app.get("/api/v1/me").token(&fx.runtime_token).await.assert_ok().json();
    assert_eq!(runtime["kind"], "runtime");
    assert_eq!(runtime["environment"]["name"], fx.environment.name.as_str());
    assert_eq!(runtime["environment"]["app"], fx.application.slug.as_str());
    assert!(runtime.get("user").is_none());

    let worker: serde_json::Value = app.get("/api/v1/me").token(&fx.worker_token).await.assert_ok().json();
    assert_eq!(worker["kind"], "build_worker");

    app.get("/api/v1/me").await.assert_unauthorized();
    app.get("/api/v1/me").token("efm_u_nope").await.assert_unauthorized();
    Ok(())
}

#[laravel::test]
async fn any_member_lists_desired_and_observed_installations(app: Application) -> laravel::Result<()> {
    let _disk = storage::fake("s3")?;
    let fx = fixture().await;
    let (_, _, artifact) = approved_artifact(&app, &fx, "1.1.0").await;
    install(&app, &fx, "tenant-a", &artifact).await.assert_ok();

    let listed: serde_json::Value = app
        .get(fx.env_url("/installations"))
        .token(&fx.viewer_token)
        .await
        .assert_ok()
        .json();
    assert_eq!(listed["environment"], fx.environment.name.as_str());
    let items = listed["installations"].as_array().cloned().unwrap_or_default();
    assert_eq!(items.len(), 1);
    assert_eq!(items[0]["tenant"], "tenant-a");
    assert_eq!(items[0]["artifact"], artifact.as_str());
    assert_eq!(items[0]["state"], "enabled");
    assert!(items[0]["observed"].is_object());
    // Each item is a protocol `installation-state`.
    eachform_protocol::parse_document(
        eachform_protocol::Document::InstallationState,
        items[0].to_string().as_bytes(),
    )
    .map_err(|error| laravel::Error::msg(error.to_string()))?;

    app.get(fx.env_url("/installations"))
        .token(&fx.runtime_token)
        .await
        .assert_forbidden();
    Ok(())
}

#[laravel::test]
async fn api_404s_name_the_missing_resource_alike_across_organizations(app: Application) -> laravel::Result<()> {
    let ours = fixture_named("acme", "fieldservice").await;
    let theirs = fixture_named("globex", "billing").await;
    let not_found = |resource: &str| json!({ "message": "Not Found", "error": "not_found", "resource": resource });

    // Their app and an app nobody has answer the same.
    for app_slug in [theirs.application.slug.as_str(), "no-such-app"] {
        app.get(format!(
            "/api/v1/apps/{app_slug}/environments/development/installations"
        ))
        .token(&ours.viewer_token)
        .await
        .assert_not_found()
        .assert_exact_json(not_found("app"));
    }
    app.get(format!(
        "/api/v1/apps/{}/environments/nowhere/installations",
        ours.application.slug
    ))
    .token(&ours.viewer_token)
    .await
    .assert_not_found()
    .assert_exact_json(not_found("environment"));
    app.get("/api/v1/builds/00000000-0000-7000-8000-000000000000")
        .token(&ours.viewer_token)
        .await
        .assert_not_found()
        .assert_exact_json(not_found("build"));

    // Web pages keep the plain error page.
    app.get(format!("/orgs/{}", theirs.organization.slug))
        .acting_as(&ours.owner)
        .await
        .assert_not_found()
        .assert_inertia()
        .component("Error");
    Ok(())
}
