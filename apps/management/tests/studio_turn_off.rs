//! Turning a tenant's own feature off and on (ADR-0043). A tenant admin turns the organization's
//! own published feature off from Studio and on again, without review, audited as the tenant's
//! actor and listed in the feature's history; another tenant reaches none of it, and a provider
//! feature is the provider's to turn off. The provider can turn a tenant's own feature off and on
//! from the API too, and who turned it off decides who turns it on. A turned-off layout frees its
//! place: another feature takes it, and turning the first on again is refused by name.

#![allow(clippy::unwrap_used)]

mod support;

use app::models::{Artifact, AuditEvent, DesiredState, ExternalTenant, Feature, Installation, TurnedOffBy};
use app::support::names::{CollectionOperations, Names};
use laravel::model::create;
use laravel::storage;
use laravel::testing::TestResponse;
use laravel::testing::prelude::*;
use serde_json::Value;
use support::blank::*;
use support::policy::{publish, use_preset};
use support::studio::{broker, session};
use support::*;

/// `tenant`'s admin turns `feature` off (`turn-off`) or on (`turn-on`) from Studio, having seen
/// `seen` installed.
async fn switch(app: &Application, broker: &str, tenant: &str, feature: &str, to: &str, seen: &str) -> TestResponse {
    let token = session(app, broker, tenant).await;
    app.post(format!("/api/v1/studio/features/{feature}/{to}"))
        .token(&token)
        .json(json!({ "expectedArtifactDigest": seen }))
        .await
}

/// The provider's `disable` or `enable` of `feature` for `tenant`.
async fn provider(app: &Application, fx: &Fixture, tenant: &str, feature: &str, action: &str) -> TestResponse {
    app.post(fx.env_url(&format!("/installations/{tenant}/{feature}/{action}")))
        .token(&fx.publisher_token)
        .json(json!({ "reason": "incident 42" }))
        .await
}

async fn installation_of(feature: &str) -> Installation {
    let feature = Feature::query()
        .filter(Feature::slug.eq(feature))
        .first()
        .await
        .unwrap()
        .unwrap();
    Installation::query()
        .filter(Installation::feature_id.eq(feature.id))
        .first()
        .await
        .unwrap()
        .unwrap()
}

fn find<'a>(features: &'a [Value], slug: &str) -> &'a Value {
    features.iter().find(|feature| feature["feature"] == slug).unwrap()
}

/// Tenant-a's own "Loaner tools", published under Open; returns its slug and artifact.
async fn published(app: &Application, w: &World) -> (String, String) {
    use_preset(app, &w.fx, "open").await;
    let (b, _) = blank(app, w, "tenant-a", "Loaner tools").await;
    let (offer, artifact) = ready_blank(app, w, &b, "1.0.0").await;
    let (_, asked) = publish(app, &w.broker, "tenant-a", &offer).await;
    asked.assert_created();
    (b.feature, artifact)
}

#[laravel::test]
async fn a_tenant_turns_its_own_feature_off_and_on_again(app: Application) -> laravel::Result<()> {
    let _disk = storage::fake("s3")?;
    let w = world(&app).await;
    let (feature, artifact) = published(&app, &w).await;

    let off = switch(&app, &w.broker, "tenant-a", &feature, "turn-off", &artifact).await;
    off.assert_ok()
        .assert_json(json!({ "feature": feature, "state": "disabled", "turnedOffBy": "tenant" }));
    let installation = installation_of(&feature).await;
    assert_eq!(installation.desired_state, DesiredState::Disabled);
    assert_eq!(installation.turned_off_by, Some(TurnedOffBy::Tenant));
    let audited = AuditEvent::first_where(AuditEvent::action.eq("installation.disabled"))
        .await?
        .unwrap();
    assert_eq!(audited.actor_type, "tenant_actor");
    // Asking again changes nothing.
    switch(&app, &w.broker, "tenant-a", &feature, "turn-off", &artifact)
        .await
        .assert_ok();
    assert_eq!(
        AuditEvent::query()
            .filter(AuditEvent::action.eq("installation.disabled"))
            .count()
            .await?,
        1
    );

    // Studio says who turned it off (this admin), and History lists it; the records are kept.
    let listed = features(&app, &w, "tenant-a").await;
    let own = find(&listed, &feature);
    assert_eq!(own["active"]["state"], "disabled");
    assert_eq!(own["active"]["artifactDigest"], json!(artifact));
    assert_eq!(own["active"]["turnedOff"]["by"], "tenant");
    assert_eq!(own["active"]["turnedOff"]["you"], true);
    assert_eq!(own["active"]["places"][0]["kind"], "pages");
    assert_eq!(own["switches"][0]["state"], "disabled");
    assert_eq!(own["switches"][0]["by"], "tenant");
    // The request that published it is done, not left publishing: "Off" says what the team has.
    assert_eq!(own["requests"][0]["state"], "active");
    // A draft refines what the team runs: it is turned on first.
    let refused = start(&app, &w, "tenant-a", json!({ "feature": feature })).await;
    refused.assert_status(409);
    assert!(
        refused.json()["message"]
            .as_str()
            .unwrap()
            .contains("is turned off for your organization. Turn it on again"),
        "{}",
        refused.json()
    );

    let on = switch(&app, &w.broker, "tenant-a", &feature, "turn-on", &artifact).await;
    on.assert_ok()
        .assert_json(json!({ "state": "enabled", "turnedOffBy": null }));
    let installation = installation_of(&feature).await;
    assert_eq!(installation.desired_state, DesiredState::Enabled);
    assert_eq!(installation.turned_off_actor, None);
    // No review: the revision was permitted when it went live, recorded as evidence.
    let enabled = AuditEvent::first_where(AuditEvent::action.eq("installation.enabled"))
        .await?
        .unwrap();
    assert_eq!(enabled.actor_type, "tenant_actor");
    let evidence = &enabled.current.as_ref().unwrap()["priorApproval"];
    assert_eq!(evidence["artifact"], json!(artifact));
    assert!(evidence["publicationRequest"].is_string(), "{evidence}");
    let listed = features(&app, &w, "tenant-a").await;
    let own = find(&listed, &feature);
    assert_eq!(own["active"]["state"], "enabled");
    assert_eq!(own["active"]["turnedOff"], Value::Null);
    assert_eq!(own["switches"][0]["state"], "enabled");
    assert_eq!(own["switches"][1]["state"], "disabled");
    Ok(())
}

#[laravel::test]
async fn another_tenant_cannot_touch_it_and_a_provider_feature_is_the_providers(
    app: Application,
) -> laravel::Result<()> {
    let _disk = storage::fake("s3")?;
    let w = world(&app).await;
    let (feature, artifact) = published(&app, &w).await;

    // Tenant B's admin, through its own session: not found, either way, and nothing changes.
    switch(&app, &w.broker, "tenant-b", &feature, "turn-off", &artifact)
        .await
        .assert_status(404);
    switch(&app, &w.broker, "tenant-a", &feature, "turn-off", &artifact)
        .await
        .assert_ok();
    switch(&app, &w.broker, "tenant-b", &feature, "turn-on", &artifact)
        .await
        .assert_status(404);
    assert_eq!(installation_of(&feature).await.desired_state, DesiredState::Disabled);

    // What the admin saw must still be installed.
    let stale = switch(&app, &w.broker, "tenant-a", &feature, "turn-on", &w.template_artifact).await;
    stale.assert_status(409);
    assert_eq!(stale.json()["code"], "stale_revision");

    // The provider's feature is the provider's to turn off.
    let theirs = switch(&app, &w.broker, "tenant-a", FEATURE, "turn-off", &w.template_artifact).await;
    theirs.assert_status(409);
    assert_eq!(theirs.json()["code"], "provider_feature");
    assert!(
        theirs.json()["message"]
            .as_str()
            .unwrap()
            .starts_with("“Installation compliance” comes from your provider"),
        "{}",
        theirs.json()
    );
    Ok(())
}

#[laravel::test]
async fn who_turned_it_off_decides_who_turns_it_on(app: Application) -> laravel::Result<()> {
    let _disk = storage::fake("s3")?;
    let w = world(&app).await;
    let (feature, artifact) = published(&app, &w).await;

    // The provider turns the tenant's own feature off: a kill switch the tenant cannot undo.
    let off = provider(&app, &w.fx, "tenant-a", &feature, "disable").await;
    off.assert_ok();
    assert_eq!(off.json()["turnedOffBy"], "provider");
    let refused = switch(&app, &w.broker, "tenant-a", &feature, "turn-on", &artifact).await;
    refused.assert_status(409);
    assert_eq!(refused.json()["code"], "turned_off_by_provider");
    let listed = features(&app, &w, "tenant-a").await;
    assert_eq!(find(&listed, &feature)["active"]["turnedOff"]["by"], "provider");
    assert_eq!(find(&listed, &feature)["active"]["turnedOff"]["you"], false);
    provider(&app, &w.fx, "tenant-a", &feature, "enable")
        .await
        .assert_ok()
        .assert_json(json!({ "state": "enabled" }));

    // The tenant turns it off: the provider does not turn it on over them, but can keep it off.
    switch(&app, &w.broker, "tenant-a", &feature, "turn-off", &artifact)
        .await
        .assert_ok();
    let over = provider(&app, &w.fx, "tenant-a", &feature, "enable").await;
    over.assert_status(409);
    assert_eq!(over.json()["code"], "turned_off_by_tenant");
    assert!(
        over.json()["message"]
            .as_str()
            .unwrap()
            .contains("off for their team in Studio"),
        "{}",
        over.json()
    );
    provider(&app, &w.fx, "tenant-a", &feature, "disable").await.assert_ok();
    assert_eq!(
        installation_of(&feature).await.turned_off_by,
        Some(TurnedOffBy::Provider)
    );
    switch(&app, &w.broker, "tenant-a", &feature, "turn-on", &artifact)
        .await
        .assert_status(409);

    // The provider does not install or roll back a tenant's own feature.
    provider(&app, &w.fx, "tenant-a", &feature, "rollback")
        .await
        .assert_status(404);
    let audited = AuditEvent::query()
        .filter(AuditEvent::action.eq("installation.enabled"))
        .count()
        .await?;
    assert_eq!(audited, 1);
    Ok(())
}

/// The reference contract with the job sidebar declared a replaceable region (the example
/// feature's panel then counts as a layout of it), activated.
async fn activate_region_contract(app: &Application, fx: &Fixture) {
    let mut bundle = contract_bundle(fx);
    bundle["slots"]["job.details.sidebar"]["region"] = json!({ "modes": ["replace"], "blocks": ["keyValue"] });
    let registered = app
        .post(fx.env_url("/contracts"))
        .token(&fx.engineer_token)
        .json(bundle)
        .await;
    registered.assert_created();
    let digest = registered.json()["digest"].as_str().unwrap().to_owned();
    app.post(fx.env_url(&format!("/contracts/{digest}/activate")))
        .token(&fx.publisher_token)
        .await
        .assert_no_content();
}

#[laravel::test]
async fn a_turned_off_layout_frees_the_page_and_cannot_take_it_back(app: Application) -> laravel::Result<()> {
    let _disk = storage::fake("s3")?;
    let fx = fixture().await;
    let broker = broker(&fx, &["tenant-a", "tenant-b"]).await;
    let (_, _, artifact) = approved_artifact(&app, &fx, "1.1.0").await;
    activate_region_contract(&app, &fx).await;
    // Tenant-a's own "Crew board" lays out the region (the same layout, for brevity).
    let stored = Artifact::query()
        .filter(Artifact::digest.eq(artifact.as_str()))
        .first()
        .await?
        .unwrap();
    let tenant_a = ExternalTenant::query()
        .filter(ExternalTenant::environment_id.eq(fx.environment.id) & ExternalTenant::external_id.eq("tenant-a"))
        .first()
        .await?
        .unwrap();
    let crew = create!(Feature {
        application_id: fx.application.id,
        slug: format!("{}{}", Feature::STUDIO_SLUG_PREFIX, "1".repeat(32)),
        owner_environment_id: Some(fx.environment.id),
        owner_tenant_id: Some(tenant_a.id),
        display_name: Some("Crew board".to_owned()),
    })
    .await?;
    let holding = create!(Installation {
        environment_id: fx.environment.id,
        tenant_id: tenant_a.id,
        feature_id: crew.id,
        artifact_id: stored.id,
        previous_artifact_id: None::<laravel::str::Uuid>,
        grants: Names::new(Vec::<String>::new()),
        collections: Names::new(Vec::<String>::new()),
        collection_operations: CollectionOperations::default(),
        desired_state: DesiredState::Enabled,
    })
    .await?;
    let refused = install(&app, &fx, "tenant-a", &artifact).await;
    refused.assert_status(409);
    assert_eq!(refused.json()["code"], "region_occupied");

    // Turned off, Crew board holds the page no more: the provider's layout takes it.
    switch(&app, &broker, "tenant-a", &crew.slug, "turn-off", &artifact)
        .await
        .assert_ok();
    install(&app, &fx, "tenant-a", &artifact).await.assert_ok();

    // Turning Crew board on again would make two layouts: refused, naming the one in the way.
    let again = switch(&app, &broker, "tenant-a", &crew.slug, "turn-on", &artifact).await;
    again.assert_status(409);
    assert_eq!(again.json()["code"], "region_occupied");
    let message = again.json()["message"].as_str().unwrap().to_owned();
    assert!(
        message.starts_with("“Installation compliance”, from your provider, already rearranges "),
        "{message}"
    );
    assert!(!message.contains("installation-compliance"), "{message}");
    assert_eq!(
        Installation::find_or_fail(holding.id).await?.desired_state,
        DesiredState::Disabled
    );
    // Another tenant cannot turn it on either.
    switch(&app, &broker, "tenant-b", &crew.slug, "turn-on", &artifact)
        .await
        .assert_status(404);

    // Once the page is free again, it turns on.
    provider(&app, &fx, "tenant-a", FEATURE, "disable").await.assert_ok();
    switch(&app, &broker, "tenant-a", &crew.slug, "turn-on", &artifact)
        .await
        .assert_ok();
    // And now the provider's layout cannot come back over it.
    let back = provider(&app, &fx, "tenant-a", FEATURE, "enable").await;
    back.assert_status(409);
    assert!(
        back.json()["message"]
            .as_str()
            .unwrap()
            .starts_with("“Crew board”, this organization’s own customization, already rearranges "),
        "{}",
        back.json()
    );
    Ok(())
}
