//! The setup checklist on an application's overview (E1-c3): each step checks itself off when
//! its record exists, and the checklist goes away once the environment is set up.

mod support;

use laravel::testing::prelude::*;
use serde_json::Value;
use support::policy::{register_catalog, use_preset};
use support::*;

async fn setup(app: &Application, fx: &Fixture) -> Value {
    let page = app
        .get(format!("/orgs/{}/apps/{}", fx.organization.slug, fx.application.slug))
        .acting_as(&fx.viewer)
        .await;
    page.assert_inertia()
        .component("applications/Show")
        .prop("setup")
        .cloned()
        .unwrap_or(Value::Null)
}

#[laravel::test]
async fn a_new_environment_checks_off_its_setup_steps_in_order(app: Application) -> laravel::Result<()> {
    let fx = fixture().await;
    // The fixture maps tenant-a and tenant-b already.
    assert_eq!(
        setup(&app, &fx).await,
        json!([{
            "environment": "development",
            "isTest": true,
            "contract": false,
            "catalog": false,
            "policy": false,
            "tenant": true,
        }])
    );

    let contract = activate_contract(&app, &fx).await;
    assert_eq!(setup(&app, &fx).await[0]["contract"], true);
    assert_eq!(setup(&app, &fx).await[0]["catalog"], false);

    register_catalog(&app, &fx, &contract).await;
    assert_eq!(setup(&app, &fx).await[0]["catalog"], true);
    assert_eq!(
        setup(&app, &fx).await[0]["policy"],
        false,
        "the seeded policy is not a choice"
    );

    use_preset(&app, &fx, "recommended").await;
    assert_eq!(
        setup(&app, &fx).await,
        json!([]),
        "a set-up environment has no checklist"
    );
    Ok(())
}
