//! One layout per replaceable region per tenant (ADR-0031): installing a feature that replaces a
//! region another of the tenant's features already replaces is refused in plain words; other
//! tenants are unaffected, and once the other feature lets go, the install goes through.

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

#[laravel::test]
async fn a_tenant_has_one_layout_of_a_region(app: Application) -> laravel::Result<()> {
    let _disk = storage::fake("s3")?;
    let fx = fixture().await;
    let (_, _, artifact) = approved_artifact(&app, &fx, "1.1.0").await;
    activate_region_contract(&app, &fx).await?;

    // Another feature of tenant-a already lays out the region (same layout, for brevity).
    let stored = Artifact::query()
        .filter(Artifact::digest.eq(artifact.as_str()))
        .first()
        .await?
        .or_abort(500)?;
    let other = create!(Feature {
        application_id: fx.application.id,
        slug: "job-workbench".to_owned(),
    })
    .await?;
    let tenant_a = ExternalTenant::query()
        .filter(ExternalTenant::environment_id.eq(fx.environment.id) & ExternalTenant::external_id.eq("tenant-a"))
        .first()
        .await?
        .or_abort(500)?
        .id;
    let holding = create!(Installation {
        environment_id: fx.environment.id,
        tenant_id: tenant_a,
        feature_id: other.id,
        artifact_id: stored.id,
        previous_artifact_id: None::<laravel::str::Uuid>,
        grants: Names::new(Vec::<String>::new()),
        collections: Names::new(Vec::<String>::new()),
        collection_operations: CollectionOperations::default(),
        desired_state: DesiredState::Disabled,
    })
    .await?;

    let refused = install(&app, &fx, "tenant-a", &artifact).await;
    refused.assert_status(409);
    assert_eq!(refused.json()["code"], "region_occupied");
    let message = refused.json()["message"].as_str().unwrap_or_default().to_owned();
    assert!(
        message.starts_with("“job-workbench” already rearranges"),
        "a plain refusal naming the other customization: {message}"
    );
    assert_eq!(
        Installation::query()
            .filter(Installation::feature_id.ne(other.id))
            .count()
            .await?,
        0
    );

    // Another tenant has no layout of the region: nothing in the way.
    install(&app, &fx, "tenant-b", &artifact).await.assert_ok();

    // Once the other feature lets go of the region, tenant-a can take it.
    holding.delete().await?;
    install(&app, &fx, "tenant-a", &artifact).await.assert_ok();
    Ok(())
}
