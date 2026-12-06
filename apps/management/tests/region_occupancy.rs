//! One layout per replaceable region per tenant (ADR-0031): installing a feature that replaces a
//! region another of the tenant's features already replaces is refused in plain words, naming
//! that feature as people see it (its display name, else a name made from its id; never the id);
//! other tenants are unaffected, and once the other feature lets go (turned off: only enabled
//! installations hold a region, ADR-0043), the install goes through and turning the first one on
//! again is refused the same way. (A tenant's own feature without a display name cannot be installed; `region_occupancy`'s unit
//! tests cover how it would read.)

mod support;

use app::models::{Artifact, DesiredState, ExternalTenant, Feature, Installation};
use app::support::names::{CollectionOperations, Names};
use laravel::model::create;
use laravel::storage;
use laravel::testing::prelude::*;
use support::*;

/// The reference contract with the job sidebar declared a replaceable region (the example
/// feature's panel then counts as a layout of it), activated.
async fn activate_region_contract(app: &Application, fx: &Fixture) -> laravel::Result<()> {
    let mut bundle = contract_bundle(fx);
    bundle["slots"]["job.details.sidebar"]["region"] = json!({ "modes": ["replace"], "blocks": ["keyValue"] });
    let registered = app
        .post(fx.env_url("/contracts"))
        .token(&fx.engineer_token)
        .json(bundle)
        .await;
    registered.assert_created();
    let digest = registered.json()["digest"].as_str().or_abort(500)?.to_owned();
    app.post(fx.env_url(&format!("/contracts/{digest}/activate")))
        .token(&fx.publisher_token)
        .await
        .assert_no_content();
    Ok(())
}

/// Who already lays out the region for tenant-a.
struct Holder {
    slug: String,
    /// A tenant's own feature (made in Studio) has an owner; a provider feature has none.
    own: bool,
    display_name: Option<String>,
}

/// An approved artifact whose install for tenant-a is refused because `holder` (installed for
/// tenant-a, enabled) already lays out the region; returns the refusal's message, the
/// artifact and the holder's installation.
async fn refused_by(
    app: &Application,
    fx: &Fixture,
    holder: Holder,
) -> laravel::Result<(String, String, Installation)> {
    let (_, _, artifact) = approved_artifact(app, fx, "1.1.0").await;
    activate_region_contract(app, fx).await?;
    // The holder lays out the region with the same layout, for brevity.
    let stored = Artifact::query()
        .filter(Artifact::digest.eq(artifact.as_str()))
        .first()
        .await?
        .or_abort(500)?;
    let tenant_a = ExternalTenant::query()
        .filter(ExternalTenant::environment_id.eq(fx.environment.id) & ExternalTenant::external_id.eq("tenant-a"))
        .first()
        .await?
        .or_abort(500)?
        .id;
    let feature = create!(Feature {
        application_id: fx.application.id,
        slug: holder.slug,
        owner_environment_id: holder.own.then_some(fx.environment.id),
        owner_tenant_id: holder.own.then_some(tenant_a),
        display_name: holder.display_name,
    })
    .await?;
    let holding = create!(Installation {
        environment_id: fx.environment.id,
        tenant_id: tenant_a,
        feature_id: feature.id,
        artifact_id: stored.id,
        previous_artifact_id: None::<laravel::str::Uuid>,
        grants: Names::new(Vec::<String>::new()),
        collections: Names::new(Vec::<String>::new()),
        collection_operations: CollectionOperations::default(),
        desired_state: DesiredState::Enabled,
    })
    .await?;

    let refused = install(app, fx, "tenant-a", &artifact).await;
    refused.assert_status(409);
    assert_eq!(refused.json()["code"], "region_occupied");
    assert_eq!(
        Installation::query()
            .filter(Installation::feature_id.ne(feature.id))
            .count()
            .await?,
        0
    );
    let message = refused.json()["message"].as_str().unwrap_or_default().to_owned();
    Ok((message, artifact, holding))
}

#[laravel::test]
async fn a_tenant_has_one_layout_of_a_region(app: Application) -> laravel::Result<()> {
    let _disk = storage::fake("s3")?;
    let fx = fixture().await;
    let holder = Holder {
        slug: "job-workbench".to_owned(),
        own: false,
        display_name: None,
    };
    let (message, artifact, holding) = refused_by(&app, &fx, holder).await?;
    // A provider feature has no display name: it is named as the Console and Studio show it,
    // from its id ("Job workbench"), never by the id itself, with what the provider can do.
    assert!(
        message.starts_with("“Job workbench” already rearranges ")
            && message.ends_with("Install a version of “Job workbench” without that layout first."),
        "{message}"
    );
    assert!(!message.contains("job-workbench"), "{message}");

    // Another tenant has no layout of the region: nothing in the way.
    install(&app, &fx, "tenant-b", &artifact).await.assert_ok();

    // Turned off, the other feature lets go of the region (ADR-0043): tenant-a can take it.
    app.post(fx.env_url("/installations/tenant-a/job-workbench/disable"))
        .token(&fx.publisher_token)
        .json(json!({ "reason": "make room" }))
        .await
        .assert_ok();
    install(&app, &fx, "tenant-a", &artifact).await.assert_ok();
    // Turning it on again would make two: refused, naming what holds it now.
    let refused = app
        .post(fx.env_url("/installations/tenant-a/job-workbench/enable"))
        .token(&fx.publisher_token)
        .json(json!({ "reason": "back" }))
        .await;
    refused.assert_status(409);
    assert_eq!(refused.json()["code"], "region_occupied");
    let message = refused.json()["message"].as_str().unwrap_or_default().to_owned();
    assert!(message.starts_with("“Installation compliance” already "), "{message}");
    let held = Installation::find_or_fail(holding.id).await?;
    assert_eq!(held.desired_state, DesiredState::Disabled);
    Ok(())
}

#[laravel::test]
async fn a_tenants_own_layout_is_named_by_its_display_name(app: Application) -> laravel::Result<()> {
    let _disk = storage::fake("s3")?;
    let fx = fixture().await;
    let holder = Holder {
        slug: format!("{}{}", Feature::STUDIO_SLUG_PREFIX, "0".repeat(32)),
        own: true,
        display_name: Some("Crew board".to_owned()),
    };
    let (message, _, _) = refused_by(&app, &fx, holder).await?;
    assert!(
        message.starts_with("“Crew board”, this organization’s own customization, already rearranges ")
            && message.ends_with("They change or remove that layout in Studio."),
        "{message}"
    );
    assert!(!message.contains(Feature::STUDIO_SLUG_PREFIX), "{message}");
    Ok(())
}
