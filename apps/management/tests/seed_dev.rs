//! `eachform:seed-dev` sets up a working local registry and is safe to run again.

use app::models::{Credential, Environment, ExternalTenant, HostApplication, Membership, Organization};
use laravel::testing::prelude::*;

#[laravel::test]
async fn seeding_twice_reuses_data_and_replaces_tokens(app: Application) -> laravel::Result<()> {
    let first = app.command("eachform:seed-dev --lease-seconds 120").await;
    first
        .assert_successful()
        .assert_output_contains("EACHFORM_ENGINEER_TOKEN=efm_u_")
        .assert_output_contains("EACHFORM_PUBLISHER_TOKEN=efm_u_")
        .assert_output_contains("EACHFORM_RUNTIME_TOKEN=efm_r_")
        .assert_output_contains("EACHFORM_BUILD_WORKER_TOKEN=efm_b_");
    app.command("eachform:seed-dev --lease-seconds 120")
        .await
        .assert_successful();

    assert_eq!(Organization::query().count().await?, 1);
    assert_eq!(Membership::query().count().await?, 4);
    assert_eq!(
        HostApplication::query()
            .filter(HostApplication::slug.eq("fieldservice"))
            .count()
            .await?,
        1
    );
    let environment = Environment::first_where(Environment::name.eq("development"))
        .await?
        .or_abort(500)?;
    assert_eq!((environment.lease_seconds, environment.is_test), (120, true));
    assert_eq!(ExternalTenant::query().count().await?, 2);
    assert_eq!(Credential::query().count().await?, 8);
    assert_eq!(
        Credential::query()
            .filter(Credential::revoked_at.is_null())
            .count()
            .await?,
        4
    );

    Ok(())
}

#[laravel::test]
async fn seeded_tokens_work_against_the_api(app: Application) -> laravel::Result<()> {
    let output = app.command("eachform:seed-dev").await;
    output.assert_successful();
    let token = |name: &str| {
        output
            .output()
            .lines()
            .find_map(|line| line.strip_prefix(&format!("{name}=")))
            .unwrap_or_default()
            .to_owned()
    };

    app.post("/api/v1/build-worker/lease")
        .token(token("EACHFORM_BUILD_WORKER_TOKEN"))
        .json(json!({ "workerId": "seeded" }))
        .await
        .assert_no_content();
    app.get("/api/v1/runtime/snapshots/latest")
        .token(token("EACHFORM_RUNTIME_TOKEN"))
        .await
        .assert_not_found();

    Ok(())
}
