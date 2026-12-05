//! Change facts (ADR-0027): registered capability catalogs, and the facts of publishing a built
//! revision for one tenant, derived from the artifacts the tenant may see and nothing else.

#![allow(clippy::unwrap_used)]

mod support;

use app::actions::access::{Member, Trace};
use app::actions::{catalogs, change_facts};
use app::models::{Environment, ExternalTenant};
use app::support::errors::Refusal;
use laravel::storage;
use laravel::testing::prelude::*;
use serde_json::Value;
use support::candidates::{CATALOG, draft, ready, setup};
use support::*;

const CATALOG_FIXTURE: &str = include_str!("../../../protocol/fixtures/change-facts/catalog.json");

/// The reference catalog, re-derived for this fixture's app, environment and `contract`.
fn catalog(fx: &Fixture, contract: &str) -> Value {
    let mut catalog: Value = serde_json::from_str(CATALOG_FIXTURE).unwrap();
    catalog["appId"] = json!(fx.application.slug);
    catalog["environment"] = json!(fx.environment.name);
    catalog["contract"] = json!(contract);
    catalog
}

async fn register(fx: &Fixture, catalog: &Value) -> laravel::Result<(String, bool)> {
    let engineer = Member::of(&fx.engineer, fx.organization.id).await?;
    let bytes = serde_json::to_vec(catalog)?;
    let (snapshot, created) = catalogs::register(
        &engineer,
        &Trace::new(),
        &fx.application.slug,
        &fx.environment.name,
        &bytes,
    )
    .await?;
    Ok((snapshot.digest, created))
}

async fn tenant(environment: &Environment, external_id: &str) -> laravel::Result<ExternalTenant> {
    ExternalTenant::query()
        .filter(ExternalTenant::environment_id.eq(environment.id) & ExternalTenant::external_id.eq(external_id))
        .first()
        .await?
        .or_abort(500)
}

fn refusal_code(error: &laravel::Error) -> Option<&'static str> {
    error.downcast_ref::<Refusal>().map(|refusal| refusal.code)
}

#[laravel::test]
async fn a_catalog_is_registered_once_for_a_registered_contract_of_its_environment(
    _app: Application,
) -> laravel::Result<()> {
    let _disk = storage::fake("s3")?;
    let fx = fixture().await;
    let contract = activate_contract(&_app, &fx).await;
    let catalog = catalog(&fx, &contract);

    let (digest_first, created) = register(&fx, &catalog).await?;
    assert!(created);
    assert_eq!(digest_first, digest(&canonical(&catalog)));
    assert_eq!(register(&fx, &catalog).await?, (digest_first.clone(), false));
    let environment = fx.environment.clone();
    let stored = catalogs::find(&environment, &digest_first).await?.or_abort(500)?;
    assert_eq!(stored.contract_digest, contract);
    assert_eq!(stored.catalog, catalog);

    let mut other_app = catalog.clone();
    other_app["appId"] = json!("another-app");
    assert_eq!(register(&fx, &other_app).await.unwrap_err().status(), 422);
    let mut unknown = catalog.clone();
    unknown["contract"] = json!("sha256:3333333333333333333333333333333333333333333333333333333333333333");
    assert_eq!(register(&fx, &unknown).await.unwrap_err().status(), 409);
    let mut malformed = catalog;
    malformed["capabilities"] = json!([]);
    assert_eq!(register(&fx, &malformed).await.unwrap_err().status(), 422);

    let viewer = Member::of(&fx.viewer, fx.organization.id).await?;
    let refused = catalogs::register(
        &viewer,
        &Trace::new(),
        &fx.application.slug,
        &fx.environment.name,
        &serde_json::to_vec(&other_app)?,
    )
    .await
    .unwrap_err();
    assert_eq!(refused.status(), 403);
    Ok(())
}

#[laravel::test]
async fn change_facts_are_derived_for_the_tenant_a_revision_was_built_for_and_nobody_else(
    app: Application,
) -> laravel::Result<()> {
    let _disk = storage::fake("s3")?;
    let s = setup(&app).await;
    let plan = draft(&app, &s, 0, "1.1.0", &studio::declared("1.1.0").0).await;
    let (_, candidate) = ready(&app, &s, 1, &plan, "1.1.0").await;
    let (catalog_digest, _) = register(&s.fx, &catalog(&s.fx, &s.contract)).await?;
    // Reloaded: the fixture's copy predates the contract activation.
    let environment = Environment::find(s.fx.environment.id).await?.or_abort(500)?;
    let tenant_a = tenant(&environment, "tenant-a").await?;
    let tenant_b = tenant(&environment, "tenant-b").await?;

    let derived = change_facts::derive(&environment, &tenant_a, &candidate, &catalog_digest).await?;
    let document = &derived.document;
    assert_eq!(derived.digest, digest(&canonical(document)));
    eachform_protocol::validate_value(eachform_protocol::Document::ChangeFacts, document).unwrap();
    assert_eq!(document["feature"], json!(FEATURE));
    assert_eq!(document["installed"]["version"], json!("1.0.0"));
    assert_eq!(document["candidate"]["version"], json!("1.1.0"));
    assert_eq!(document["contract"], json!(s.contract));
    assert_eq!(document["catalog"], json!(catalog_digest));
    // The declarative 1.1.0 drops the 1.0.0 guard module and its hook requirement.
    let facts = document["facts"].as_array().unwrap();
    assert!(
        facts
            .iter()
            .any(|fact| fact["fact"] == "guard.removed" && fact["hook"] == "job.beforeComplete"),
        "{document}"
    );
    assert_eq!(
        change_facts::derive(&environment, &tenant_a, &candidate, &catalog_digest)
            .await?
            .digest,
        derived.digest,
    );

    // Tenant B was never offered tenant A's draft build, nor has it installed the base.
    for artifact in [&candidate, &s.base] {
        let error = change_facts::derive(&environment, &tenant_b, artifact, &catalog_digest)
            .await
            .unwrap_err();
        assert_eq!(error.status(), 404);
    }
    // Tenant A's installed base is in its history: restoring it is derived like a publish.
    let restore = change_facts::derive(&environment, &tenant_a, &s.base, &catalog_digest).await?;
    assert_eq!(restore.document["installed"]["version"], json!("1.0.0"));

    // The catalog the conversation pinned was never registered: no facts, fail closed.
    let error = change_facts::derive(&environment, &tenant_a, &candidate, CATALOG)
        .await
        .unwrap_err();
    assert_eq!(refusal_code(&error), Some("catalog_unavailable"));
    Ok(())
}

#[laravel::test]
async fn another_organizations_tenant_finds_none_of_its_artifacts(app: Application) -> laravel::Result<()> {
    let _disk = storage::fake("s3")?;
    let s = setup(&app).await;
    let (catalog_digest, _) = register(&s.fx, &catalog(&s.fx, &s.contract)).await?;
    let other = fixture_named("globex", "dispatch").await;
    let other_tenant = tenant(&other.environment, "tenant-a").await?;

    let error = change_facts::derive(&other.environment, &other_tenant, &s.base, &catalog_digest)
        .await
        .unwrap_err();
    assert_eq!(error.status(), 404);
    // A tenant of one environment with another environment's scope is refused before any lookup.
    let error = change_facts::derive(&s.fx.environment, &other_tenant, &s.base, &catalog_digest)
        .await
        .unwrap_err();
    assert_eq!(error.status(), 404);
    Ok(())
}
