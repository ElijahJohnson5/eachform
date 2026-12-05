//! Tenants' own features in the Console (ADR-0033): the features list, the feature page, Tenants
//! & installs and the review inbox show a feature a tenant made in Studio by the name its tenant
//! gave it and "made by" that tenant, without offering to install it for anyone; another
//! organization finds nothing.

#![allow(clippy::unwrap_used)]

mod support;

use laravel::storage;
use laravel::testing::prelude::*;
use serde_json::Value;
use support::blank::*;
use support::policy::publish;
use support::*;

fn app_page(fx: &Fixture, rest: &str) -> String {
    format!("/orgs/{}/apps/{}{rest}", fx.organization.slug, fx.application.slug)
}

#[laravel::test]
async fn the_console_shows_a_tenants_own_feature_as_made_by_that_tenant(app: Application) -> laravel::Result<()> {
    let _disk = storage::fake("s3")?;
    let w = world(&app).await;
    let fx = &w.fx;
    let (b, _) = blank(&app, &w, "tenant-a", "Loaner tools").await;
    let (offer, _) = ready_blank(&app, &w, &b, "1.0.0").await;
    let (_, asked) = publish(&app, &w.broker, "tenant-a", &offer).await;
    asked.assert_created();

    let own = |features: Vec<Value>| {
        features
            .into_iter()
            .find(|feature| feature["slug"] == b.feature.as_str())
    };
    app.get(app_page(fx, "/features"))
        .acting_as(&fx.viewer)
        .await
        .assert_inertia()
        .component("features/Index")
        .satisfies("features", |features: Vec<Value>| {
            own(features).is_some_and(|feature| {
                feature["name"] == "Loaner tools"
                    && feature["madeBy"]["externalId"] == "tenant-a"
                    && feature["latestVersion"] == "1.0.0"
                    && feature["waiting"] == 1
            })
        })
        .satisfies("features", |features: Vec<Value>| {
            features
                .iter()
                .any(|feature| feature["slug"] == FEATURE && feature["madeBy"].is_null())
        });
    app.get(app_page(fx, &format!("/features/{}", b.feature)))
        .acting_as(&fx.viewer)
        .await
        .assert_inertia()
        .component("features/Show")
        .equals("feature.display_name", "Loaner tools")
        .equals("madeBy.externalId", "tenant-a")
        .equals("tenants.0.tenant.externalId", "tenant-a")
        .has("tenants.0.waiting.id");
    app.get(app_page(
        fx,
        &format!("/environments/{}/installations", fx.environment.name),
    ))
    .acting_as(&fx.viewer)
    .await
    .assert_inertia()
    .satisfies("features", |features: Vec<Value>| {
        own(features).is_some_and(|feature| {
            feature["madeBy"]["externalId"] == "tenant-a" && feature["installable"] == serde_json::json!([])
        })
    });
    app.get(app_page(fx, "/reviews"))
        .acting_as(&fx.viewer)
        .await
        .assert_inertia()
        .equals("inbox.waiting.0.featureName", "Loaner tools");

    // Another organization finds nothing.
    let other = fixture_named("globex", "otherapp").await;
    app.get(app_page(fx, &format!("/features/{}", b.feature)))
        .acting_as(&other.owner)
        .await
        .assert_not_found();
    Ok(())
}
