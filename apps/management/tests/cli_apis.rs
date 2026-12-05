//! The control-plane APIs the CLI works from (E7-d): apps and environments (list, and create for
//! owners with `apps:write`), an environment's builds, and tenant mappings. Every route is scoped
//! to the token's organization: another organization's app is a plain 404.

mod support;

use app::models::{AuditEvent, BuildRun, BuildStatus, Environment, ExternalTenant};
use laravel::model::update;
use laravel::storage;
use laravel::testing::prelude::*;
use support::*;

/// Every user scope, `apps:write` included.
const OWNER_SCOPES: [&str; 6] = [
    "contracts:write",
    "drafts:write",
    "builds:write",
    "releases:approve",
    "installations:write",
    "apps:write",
];

#[laravel::test]
async fn apps_list_the_tokens_organization_with_environments(app: Application) -> laravel::Result<()> {
    let fx = fixture().await;
    let other = fixture_named("globex", "globex-app").await;

    let listed = app.get("/api/v1/apps").token(&fx.viewer_token).await;
    listed.assert_ok().assert_json(json!({
        "organization": { "slug": "acme" },
        "role": "viewer",
        "canCreate": false,
        "apps": [{
            "slug": "fieldservice",
            "environments": [{
                "id": fx.environment.id,
                "name": "development",
                "isTest": true,
                "leaseSeconds": 3600,
            }],
        }],
    }));
    assert_eq!(listed.json()["apps"].as_array().map(Vec::len), Some(1));
    assert!(!listed.text().contains("globex"), "another organization's app leaks");

    app.get("/api/v1/apps/fieldservice")
        .token(&fx.engineer_token)
        .await
        .assert_ok()
        .assert_json(json!({ "slug": "fieldservice", "environments": [{ "name": "development" }] }));
    // Another organization's app is "no such app", never 403.
    app.get(format!("/api/v1/apps/{}", other.application.slug))
        .token(&fx.owner_token)
        .await
        .assert_not_found()
        .assert_json(json!({ "error": "not_found", "resource": "app" }));
    app.get("/api/v1/apps").await.assert_unauthorized();
    app.get("/api/v1/apps")
        .token(&fx.runtime_token)
        .await
        .assert_forbidden();

    Ok(())
}

#[laravel::test]
async fn only_owners_with_apps_write_create_apps_and_environments(app: Application) -> laravel::Result<()> {
    let fx = fixture().await;
    let owner = token(&fx.owner, &fx.organization, &OWNER_SCOPES).await;
    let engineer = token(&fx.engineer, &fx.organization, &OWNER_SCOPES).await;

    app.get("/api/v1/apps")
        .token(&owner)
        .await
        .assert_json(json!({ "role": "owner", "canCreate": true }));
    // The owner's token without `apps:write` cannot; an engineer's cannot even with it.
    app.get("/api/v1/apps")
        .token(&fx.owner_token)
        .await
        .assert_json(json!({ "canCreate": false }));
    for denied in [&fx.owner_token, &engineer] {
        app.post("/api/v1/apps")
            .token(denied)
            .json(json!({ "slug": "shop" }))
            .await
            .assert_forbidden();
    }

    app.post("/api/v1/apps")
        .token(&owner)
        .json(json!({ "slug": "shop", "name": "Shop" }))
        .await
        .assert_created()
        .assert_json(json!({ "slug": "shop", "name": "Shop", "environments": [] }));
    app.post("/api/v1/apps")
        .token(&owner)
        .json(json!({ "slug": "shop" }))
        .await
        .assert_status(409);
    app.post("/api/v1/apps")
        .token(&owner)
        .json(json!({ "slug": "Not A Slug" }))
        .await
        .assert_unprocessable();
    app.post("/api/v1/apps")
        .token(&owner)
        .json(json!({ "slug": "shop2", "extra": true }))
        .await
        .assert_unprocessable();

    app.post("/api/v1/apps/shop/environments")
        .token(&engineer)
        .json(json!({ "name": "development" }))
        .await
        .assert_forbidden();
    app.post("/api/v1/apps/shop/environments")
        .token(&owner)
        .json(json!({ "name": "development" }))
        .await
        .assert_created()
        .assert_json(json!({ "name": "development", "isTest": true, "leaseSeconds": 86_400 }));
    app.post("/api/v1/apps/shop/environments")
        .token(&owner)
        .json(json!({ "name": "development" }))
        .await
        .assert_status(409);
    app.post("/api/v1/apps/shop/environments")
        .token(&owner)
        .json(json!({ "name": "production", "isTest": false, "leaseSeconds": 60 }))
        .await
        .assert_unprocessable();
    app.post("/api/v1/apps/missing/environments")
        .token(&owner)
        .json(json!({ "name": "development" }))
        .await
        .assert_not_found();

    let created = Environment::first_where(Environment::name.eq("development") & Environment::is_test.eq(true))
        .await?
        .or_abort(500)?;
    assert!(created.lease_seconds > 0);
    assert!(
        AuditEvent::query()
            .filter(AuditEvent::action.eq("application.created"))
            .exists()
            .await?
    );
    let actor = AuditEvent::first_where(AuditEvent::action.eq("environment.created"))
        .await?
        .or_abort(500)?;
    assert_eq!(actor.actor_type, "user_token");

    Ok(())
}

#[laravel::test]
async fn builds_list_newest_first_by_feature_and_state(app: Application) -> laravel::Result<()> {
    let _disk = storage::fake("s3")?;
    let fx = fixture().await;
    let other = fixture_named("globex", "globex-app").await;
    let (_, first_run, first) = approved_artifact(&app, &fx, "1.0.0").await;
    let (revision, source) = push_draft(&app, &fx, "1.1.0").await;
    let queued = queue_build(&app, &fx, revision).await;
    // A Studio draft build (one tenant's) is not a provider build.
    let mut studio = BuildRun::factory().create().await?;
    update!(studio {
        application_id: fx.application.id,
        environment_id: Some(fx.environment.id),
        scope_tenant_id: Some(tenant_id(&fx, "tenant-a").await?),
        source_digest: Some(source),
    })
    .await?;

    let url = fx.env_url("/builds");
    let page = app.get(&url).token(&fx.viewer_token).await;
    page.assert_ok();
    let body = page.json();
    let ids: Vec<&str> = body["data"]
        .as_array()
        .or_abort(500)?
        .iter()
        .filter_map(|build| build["id"].as_str())
        .collect();
    assert_eq!(ids, [queued.to_string(), first_run.to_string()]);
    assert_eq!(body["data"][0]["state"], "queued");
    assert_eq!(body["data"][0]["revision"], revision);
    assert_eq!(body["data"][1]["feature"], FEATURE);
    assert_eq!(body["data"][1]["artifactDigest"], first);
    assert_eq!(body["data"][1]["version"], "1.0.0");

    app.get(format!("{url}?feature={FEATURE}&status=succeeded&limit=1"))
        .token(&fx.viewer_token)
        .await
        .assert_ok()
        .assert_json(json!({ "data": [{ "id": first_run, "state": "succeeded" }], "next_cursor": null }));
    let paged = app.get(format!("{url}?limit=1")).token(&fx.viewer_token).await;
    paged.assert_ok().assert_json(json!({ "data": [{ "id": queued }] }));
    let cursor = paged.json()["next_cursor"].as_str().or_abort(500)?.to_owned();
    app.get(format!("{url}?limit=1&cursor={cursor}"))
        .token(&fx.viewer_token)
        .await
        .assert_json(json!({ "data": [{ "id": first_run }] }));
    let none = app
        .get(format!("{url}?feature=no-such-feature"))
        .token(&fx.viewer_token)
        .await;
    none.assert_ok();
    assert_eq!(none.json()["data"].as_array().map(Vec::len), Some(0));
    app.get(format!("{url}?status=sideways"))
        .token(&fx.viewer_token)
        .await
        .assert_unprocessable();

    app.get(other.env_url("/builds"))
        .token(&fx.viewer_token)
        .await
        .assert_not_found();
    assert_eq!(
        BuildRun::query()
            .filter(BuildRun::status.eq(BuildStatus::Queued))
            .count()
            .await?,
        2
    );

    Ok(())
}

#[laravel::test]
async fn tenants_are_listed_and_mapped_for_development(app: Application) -> laravel::Result<()> {
    let fx = fixture().await;
    let other = fixture_named("globex", "globex-app").await;
    let owner = token(&fx.owner, &fx.organization, &OWNER_SCOPES).await;
    let tenants = fx.env_url("/tenants");

    app.get(&tenants)
        .token(&fx.viewer_token)
        .await
        .assert_ok()
        .assert_json(json!({
            "app": "fieldservice",
            "environment": "development",
            "tenants": [
                { "externalId": "tenant-a", "studioEnabled": false },
                { "externalId": "tenant-b", "studioEnabled": false },
            ],
        }));
    app.get(other.env_url("/tenants"))
        .token(&fx.viewer_token)
        .await
        .assert_not_found();

    let acme = fx.env_url("/tenants/acme");
    app.put(&acme)
        .token(&fx.engineer_token)
        .json(json!({}))
        .await
        .assert_forbidden();
    app.put(&acme)
        .token(&fx.publisher_token)
        .json(json!({ "name": "Acme" }))
        .await
        .assert_created()
        .assert_json(json!({ "externalId": "acme", "name": "Acme", "studioEnabled": false }));
    app.put(&acme)
        .token(&fx.publisher_token)
        .await
        .assert_ok()
        .assert_json(json!({ "externalId": "acme" }));
    // Studio eligibility is the owner's, with apps:write, as in the Console.
    app.put(&acme)
        .token(&fx.publisher_token)
        .json(json!({ "studio": true }))
        .await
        .assert_forbidden();
    app.put(&acme)
        .token(&owner)
        .json(json!({ "studio": true }))
        .await
        .assert_ok()
        .assert_json(json!({ "externalId": "acme", "studioEnabled": true }));
    app.put(fx.env_url("/tenants/bad%20id"))
        .token(&fx.publisher_token)
        .await
        .assert_unprocessable();
    app.put(other.env_url("/tenants/acme"))
        .token(&fx.publisher_token)
        .await
        .assert_not_found();

    // Production tenants are mapped in the Console.
    let mut environment = fx.environment.clone();
    update!(environment { is_test: false }).await?;
    app.put(fx.env_url("/tenants/initech"))
        .token(&fx.publisher_token)
        .await
        .assert_status(409)
        .assert_json(json!({ "code": "not_a_test_environment" }));
    assert!(
        ExternalTenant::first_where(ExternalTenant::external_id.eq("initech"))
            .await?
            .is_none()
    );
    app.assert_database_has("audit_events", json!({ "action": "tenant.mapped" }))
        .await;

    Ok(())
}

async fn tenant_id(fx: &Fixture, external_id: &str) -> laravel::Result<laravel::str::Uuid> {
    Ok(ExternalTenant::query()
        .filter(ExternalTenant::environment_id.eq(fx.environment.id) & ExternalTenant::external_id.eq(external_id))
        .first()
        .await?
        .or_abort(500)?
        .id)
}
