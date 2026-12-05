//! Tenants & installs in the Console (E1-c3): tenants are named in place, Roll back and Turn off
//! apply only to the revision the person saw, and grants come with the host's own words.

mod support;

use app::models::{Artifact, AuditEvent, DesiredState, ExternalTenant, Installation};
use laravel::testing::prelude::*;
use support::{FEATURE, Fixture, approve, approved_artifact, build_artifact, fixture, fixture_named, install};

fn env(fx: &Fixture, rest: &str) -> String {
    format!(
        "/orgs/{}/apps/{}/environments/{}{rest}",
        fx.organization.slug, fx.application.slug, fx.environment.name
    )
}

async fn tenant(external_id: &str) -> laravel::Result<ExternalTenant> {
    ExternalTenant::first_where(ExternalTenant::external_id.eq(external_id))
        .await?
        .ok_or_else(|| laravel::Error::msg("no such tenant"))
}

#[laravel::test]
async fn publishers_name_a_tenant_the_host_mapped_by_id(app: Application) -> laravel::Result<()> {
    let fx = fixture().await;
    let name = env(&fx, "/tenants/tenant-a/name");

    app.put(&name)
        .acting_as(&fx.publisher)
        .from(&env(&fx, "/installations"))
        .form([("name", "  Northwind Plumbing ")])
        .await
        .assert_redirect_to(env(&fx, "/installations"));
    let named = tenant("tenant-a").await?;
    assert_eq!(named.name.as_deref(), Some("Northwind Plumbing"));
    assert_eq!(named.external_id, "tenant-a", "only the display name changes");
    let event = AuditEvent::first_where(AuditEvent::action.eq("tenant.renamed"))
        .await?
        .ok_or_else(|| laravel::Error::msg("no audit event"))?;
    assert_eq!(event.previous, Some(json!({ "externalId": "tenant-a", "name": null })));
    assert_eq!(
        event.current,
        Some(json!({ "externalId": "tenant-a", "name": "Northwind Plumbing" }))
    );

    // Owners may rename too; a blank or multi-line name is a form error.
    app.put(&name)
        .acting_as(&fx.owner)
        .form([("name", "Northwind")])
        .await
        .assert_redirect();
    assert_eq!(tenant("tenant-a").await?.name.as_deref(), Some("Northwind"));
    for bad in ["   ", "Two\nlines"] {
        app.put(&name)
            .acting_as(&fx.publisher)
            .from(&env(&fx, "/installations"))
            .form([("name", bad)])
            .await
            .assert_redirect_back_with_errors(&["name"]);
    }
    assert_eq!(tenant("tenant-a").await?.name.as_deref(), Some("Northwind"));

    // A tenant the environment does not map is not found.
    app.put(env(&fx, "/tenants/tenant-z/name"))
        .acting_as(&fx.publisher)
        .form([("name", "Nobody")])
        .await
        .assert_not_found();
    Ok(())
}

#[laravel::test]
async fn only_publishers_and_owners_of_the_organization_rename(app: Application) -> laravel::Result<()> {
    let fx = fixture().await;
    let other = fixture_named("globex", "otherapp").await;
    let name = env(&fx, "/tenants/tenant-b/name");
    for user in [&fx.engineer, &fx.viewer] {
        let response = app.put(&name).acting_as(user).form([("name", "Birchwood")]).await;
        assert_eq!(response.error().map(|error| error.status().as_u16()), Some(403));
    }
    // Another organization's owner: the same 404 as for an organization that does not exist.
    let response = app
        .put(&name)
        .acting_as(&other.owner)
        .form([("name", "Birchwood")])
        .await;
    assert_eq!(response.error().map(|error| error.status().as_u16()), Some(404));
    assert_eq!(tenant("tenant-b").await?.name, None);

    // The page offers renaming only to those who may.
    let page = app.get(env(&fx, "/installations")).acting_as(&fx.viewer).await;
    page.assert_inertia().equals("org.can.install", false);
    Ok(())
}

#[laravel::test]
async fn roll_back_and_turn_off_apply_only_to_the_revision_the_person_saw(app: Application) -> laravel::Result<()> {
    let fx = fixture().await;
    let (contract, _, first) = approved_artifact(&app, &fx, "1.0.0").await;
    let (run, second) = build_artifact(&app, &fx, &contract, "1.1.0").await;
    approve(&app, &fx, run, &second).await;
    install(&app, &fx, "tenant-a", &first).await.assert_ok();
    install(&app, &fx, "tenant-a", &second).await.assert_ok();
    let installation = env(&fx, &format!("/installations/tenant-a/{FEATURE}"));
    let page = env(&fx, "/installations");

    // The page showed `first`; a teammate moved it to `second` since.
    for action in ["rollback", "disable"] {
        app.post(format!("{installation}/{action}"))
            .acting_as(&fx.publisher)
            .from(&page)
            .form([
                ("reason", "looked at an old page"),
                ("expected_artifact", first.as_str()),
            ])
            .await
            .assert_redirect_back_with_errors(&["expected_artifact"]);
    }
    let unchanged = Installation::query().first().await?.or_abort(500)?;
    assert_eq!(Artifact::find_or_fail(unchanged.artifact_id).await?.digest, second);
    assert_eq!(unchanged.desired_state, DesiredState::Enabled);
    assert!(
        AuditEvent::first_where(AuditEvent::action.eq("installation.rolled_back"))
            .await?
            .is_none()
    );

    // Without the revision it saw, the Console's form is refused before anything is looked up.
    app.post(format!("{installation}/rollback"))
        .acting_as(&fx.publisher)
        .from(&page)
        .form([("reason", "no binding")])
        .await
        .assert_redirect_back_with_errors(&["expected_artifact"]);

    // Bound to what is installed, both go through, and the toast names the tenant.
    app.post(format!("{installation}/rollback"))
        .acting_as(&fx.publisher)
        .form([
            ("reason", "1.1.0 breaks completion"),
            ("expected_artifact", second.as_str()),
        ])
        .await
        .assert_redirect_to(&page);
    let rolled = Installation::query().first().await?.or_abort(500)?;
    assert_eq!(Artifact::find_or_fail(rolled.artifact_id).await?.digest, first);
    app.post(format!("{installation}/disable"))
        .acting_as(&fx.publisher)
        .form([("reason", "incident 7"), ("expected_artifact", first.as_str())])
        .await
        .assert_redirect_to(&page);
    assert_eq!(
        Installation::query().first().await?.or_abort(500)?.desired_state,
        DesiredState::Disabled
    );
    Ok(())
}

#[laravel::test]
async fn the_page_carries_the_hosts_words_for_permissions(app: Application) -> laravel::Result<()> {
    let fx = fixture().await;
    let blank = app.get(env(&fx, "/installations")).acting_as(&fx.publisher).await;
    blank
        .assert_inertia()
        .component("installations/Index")
        .equals("vocabulary", json!({ "permissions": {}, "capabilities": {} }));

    let (_, _, artifact) = approved_artifact(&app, &fx, "1.0.0").await;
    install(&app, &fx, "tenant-a", &artifact).await.assert_ok();
    let page = app.get(env(&fx, "/installations")).acting_as(&fx.publisher).await;
    let shown = page.assert_inertia();
    shown.equals("installations.0.grants", json!(["jobs.read"]));
    let described = shown
        .prop("vocabulary.permissions")
        .and_then(|permissions| permissions.get("jobs.read"))
        .and_then(serde_json::Value::as_str)
        .map(str::to_owned);
    assert!(
        described.is_some_and(|text| !text.is_empty()),
        "the contract's description of jobs.read"
    );
    Ok(())
}
