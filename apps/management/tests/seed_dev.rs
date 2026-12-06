//! `eachform:seed-dev` sets up a working local registry and is safe to run again.

use app::models::{Credential, Environment, ExternalTenant, HostApplication, Membership, Organization};
use laravel::testing::prelude::*;
use serde_json::Value;

#[laravel::test]
async fn seeding_twice_reuses_data_and_replaces_tokens(app: Application) -> laravel::Result<()> {
    let first = app.command("eachform:seed-dev --lease-seconds 120").await;
    first
        .assert_successful()
        .assert_output_contains("EACHFORM_ENGINEER_TOKEN=efm_u_")
        .assert_output_contains("EACHFORM_PUBLISHER_TOKEN=efm_u_")
        .assert_output_contains("EACHFORM_OWNER_TOKEN=efm_u_")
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
    assert_eq!(Credential::query().count().await?, 10);
    assert_eq!(
        Credential::query()
            .filter(Credential::revoked_at.is_null())
            .count()
            .await?,
        5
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
    // One owner token registers and activates contracts (`eachform contracts sync`).
    app.get("/api/v1/apps")
        .token(token("EACHFORM_OWNER_TOKEN"))
        .await
        .assert_ok();

    Ok(())
}

fn seeded(output: &str) -> Value {
    output
        .lines()
        .find_map(|line| {
            serde_json::from_str::<Value>(line)
                .ok()
                .filter(|v| v["seed"] == "eachform-dev")
        })
        .unwrap_or(Value::Null)
}

/// `eachform dev --local` provisions the project's own app (E7-d): ids and only the tokens it
/// asks for, as one JSON line; the tokens it does not ask for keep working.
#[laravel::test]
async fn seeding_an_app_prints_ids_and_the_tokens_asked_for(app: Application) -> laravel::Result<()> {
    let first = app
        .command(
            "eachform:seed-dev --app shop --environment development --tenant acme \
             --runtime-credential --studio-broker --cli-token --build-worker --json",
        )
        .await;
    first.assert_successful();
    let seed = seeded(first.output());
    assert_eq!(seed["organization"], "acme");
    assert_eq!(seed["app"], "shop");
    assert_eq!(seed["tenant"], json!({ "externalId": "acme", "studioEnabled": true }));
    let environment = Environment::first_where(Environment::name.eq("development"))
        .await?
        .or_abort(500)?;
    assert_eq!(seed["environment"]["id"], json!(environment.id));
    assert!(environment.is_test);
    let token = |seed: &Value, name: &str| seed["tokens"][name].as_str().unwrap_or_default().to_owned();
    let cli = token(&seed, "cli");
    let runtime = token(&seed, "runtime");
    let broker = token(&seed, "studioBroker");
    assert!(cli.starts_with("efm_u_") && runtime.starts_with("efm_r_") && broker.starts_with("efm_sb_"));

    app.get("/api/v1/me").token(&cli).await.assert_ok().assert_json(
        json!({ "role": "owner", "credential": { "scopes": [
            "apps:write", "builds:write", "contracts:write", "drafts:write", "installations:write", "releases:approve",
        ] } }),
    );
    app.get("/api/v1/apps/shop/environments/development/tenants")
        .token(&cli)
        .await
        .assert_json(json!({ "tenants": [{ "externalId": "acme", "studioEnabled": true }] }));
    app.post("/api/v1/apps/shop/environments/development/guard-rollouts")
        .token(&broker)
        .json(json!({
            "tenant": "acme", "hook": "job.beforeComplete", "state": "open", "generation": 0,
            "reportId": "seeded-report-000001",
        }))
        .await
        .assert_created();

    // Again, asking only for a new CLI token: nothing else is created or revoked.
    let second = app
        .command("eachform:seed-dev --app shop --environment development --tenant acme --cli-token --json")
        .await;
    second.assert_successful();
    let again = seeded(second.output());
    assert_eq!(again["environment"]["id"], seed["environment"]["id"]);
    assert_eq!(again["tokens"].as_object().map(|t| t.len()), Some(1));
    app.get("/api/v1/me").token(&cli).await.assert_unauthorized();
    app.get("/api/v1/me").token(token(&again, "cli")).await.assert_ok();
    app.get("/api/v1/runtime/snapshots/latest")
        .token(&runtime)
        .await
        .assert_not_found();
    assert_eq!(HostApplication::query().count().await?, 1);
    assert_eq!(ExternalTenant::query().count().await?, 1);

    app.command("eachform:seed-dev --app Bad_Slug --json")
        .await
        .assert_failed();

    Ok(())
}
