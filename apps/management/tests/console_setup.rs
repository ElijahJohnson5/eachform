//! `console:setup` makes this control plane the provider of the Console's own features, and is
//! safe to run again.
#![allow(clippy::unwrap_used)]

mod support;

use app::models::{
    CatalogSnapshot, ContractSnapshot, Credential, Environment, ExternalTenant, HostApplication, Membership,
    Organization, Role, User,
};
use laravel::testing::prelude::*;
use serde_json::Value;

const SETUP: &str = "console:setup --owner console-owner@example.test --json";

/// Setup names the tests' storage role, which an administrator made (`support::storage`).
fn with_storage() -> Application {
    app::testing::configure()
        .with_envs([("EACHFORM_STORAGE_DATABASE_URL", support::storage::url())])
        .create()
}

fn result(output: &str) -> Value {
    output.lines().find_map(|line| serde_json::from_str(line).ok()).unwrap()
}

async fn live_credentials(name: &str) -> u64 {
    Credential::query()
        .filter(Credential::name.eq(name) & Credential::revoked_at.is_null())
        .count()
        .await
        .unwrap()
}

#[laravel::test(app = with_storage)]
async fn setup_twice_reuses_everything_and_leaves_other_tokens_alone(app: Application) -> laravel::Result<()> {
    support::storage::ensure_role().await;
    // A developer machine: the dev seed's organization and its CLI token exist already.
    app.command("eachform:seed-dev --app fieldservice --tenant tenant-a --cli-token")
        .await
        .assert_successful();
    let dev_cli = live_credentials("dev-seed cli").await;
    assert!(dev_cli > 0);

    let first = app.command(SETUP).await;
    first.assert_successful();
    let first = result(first.output());
    let token = first["runtimeToken"].as_str().unwrap();
    assert!(token.starts_with("efm_r_"));
    assert_eq!(first["organization"], "eachform");
    assert_eq!(first["app"], "console");
    assert_eq!(first["environment"]["name"], "development");
    assert_eq!(first["tenants"].as_array().map(Vec::len), Some(1));
    assert_eq!(first["tenants"][0]["organization"], "acme");

    let second = app.command(SETUP).await;
    second.assert_successful();
    let second = result(second.output());
    assert_eq!(second["runtimeToken"], Value::Null, "the credential is kept");
    assert_eq!(second["contract"], first["contract"]);
    assert_eq!(second["environment"], first["environment"]);

    let provider = Organization::first_where(Organization::slug.eq("eachform"))
        .await?
        .unwrap();
    let owner = User::first_where(User::email.eq("console-owner@example.test"))
        .await?
        .unwrap();
    let role = Membership::query()
        .filter(Membership::organization_id.eq(provider.id) & Membership::user_id.eq(owner.id))
        .value(Membership::role)
        .await?;
    assert_eq!(role, Some(Role::Owner));
    let apps = HostApplication::query()
        .filter(HostApplication::organization_id.eq(provider.id))
        .get()
        .await?;
    assert_eq!(apps.iter().map(|a| a.slug.as_str()).collect::<Vec<_>>(), ["console"]);
    let environment = Environment::first_where(Environment::application_id.eq(apps[0].id))
        .await?
        .unwrap();
    assert!(environment.is_test);

    // Every other organization is a tenant, by its UUID.
    let acme = Organization::first_where(Organization::slug.eq("acme")).await?.unwrap();
    let tenants = ExternalTenant::query()
        .filter(ExternalTenant::environment_id.eq(environment.id))
        .get()
        .await?;
    assert_eq!(tenants.len(), 1);
    assert_eq!(tenants[0].external_id, acme.id.to_string());
    assert_eq!(tenants[0].name.as_deref(), Some(acme.name.as_str()));

    // The exported contract is the active one, with its catalog.
    let digest = first["contract"]["digest"].as_str().unwrap();
    let active = ContractSnapshot::find(environment.active_contract_id.unwrap())
        .await?
        .unwrap();
    assert_eq!(active.digest, digest);
    let committed: Value = serde_json::from_str(include_str!("../eachform/contracts/console.contract.json")).unwrap();
    assert_eq!(active.bundle, committed);
    let catalogs = CatalogSnapshot::query()
        .filter(CatalogSnapshot::environment_id.eq(environment.id))
        .get()
        .await?;
    assert_eq!(catalogs.len(), 1);
    assert_eq!(catalogs[0].contract_digest, digest);
    // The catalog offers features.addNote to authors; the environment's policy is Recommended
    // with no action switched on, so a page that adds notes is reviewed
    // (`console_setup_policy.rs`).
    assert_eq!(
        catalogs[0].catalog["capabilities"]["action:features.addNote"]["authorable"],
        true
    );
    let policy = app::actions::publish_policies::current(&environment).await?;
    assert_eq!(policy.policy, eachform_server::protocol::recommended_policy(Vec::new()));
    assert_eq!(first["policy"]["set"], true);
    assert_eq!(second["policy"]["set"], false);
    assert_eq!(second["policy"]["revision"], first["policy"]["revision"]);

    // One runtime credential for the Console's environment; the dev seed's CLI token untouched.
    assert_eq!(live_credentials("console runtime (development)").await, 1);
    let credential = Credential::first_where(Credential::name.eq("console runtime (development)"))
        .await?
        .unwrap();
    assert_eq!(credential.environment_id, Some(environment.id));
    assert_eq!(live_credentials("dev-seed cli").await, dev_cli);

    // Rotation replaces it, still one live.
    let rotated = app
        .command("console:setup --owner console-owner@example.test --rotate-runtime-credential --json")
        .await;
    rotated.assert_successful();
    assert_ne!(result(rotated.output())["runtimeToken"].as_str(), Some(token));
    assert_eq!(live_credentials("console runtime (development)").await, 1);
    Ok(())
}

#[laravel::test(app = with_storage)]
async fn setup_maps_only_the_tenants_it_is_given(app: Application) -> laravel::Result<()> {
    support::storage::ensure_role().await;
    for slug in ["acme", "globex"] {
        laravel::model::create!(Organization { name: slug, slug }).await?;
    }
    let output = app.command(&format!("{SETUP} --tenant globex")).await;
    output.assert_successful();
    let mapped = result(output.output())["tenants"].clone();
    assert_eq!(mapped.as_array().map(Vec::len), Some(1));
    assert_eq!(mapped[0]["organization"], "globex");

    app.command(&format!("{SETUP} --tenant nowhere")).await.assert_failed();
    Ok(())
}

#[laravel::test(app = with_storage)]
async fn setup_never_promotes_a_member(app: Application) -> laravel::Result<()> {
    let provider = laravel::model::create!(Organization {
        name: "Eachform",
        slug: "eachform"
    })
    .await?;
    let user = User::factory().create().await?;
    laravel::model::create!(Membership {
        organization_id: provider.id,
        user_id: user.id,
        role: Role::Viewer,
    })
    .await?;
    app.command(&format!("console:setup --owner {}", user.email))
        .await
        .assert_failed();
    assert_eq!(HostApplication::query().count().await?, 0);
    Ok(())
}

#[laravel::test(app = with_storage)]
async fn setup_with_studio_mints_one_broker_and_turns_studio_on_for_the_tenants(
    app: Application,
) -> laravel::Result<()> {
    support::storage::ensure_role().await;
    laravel::model::create!(Organization {
        name: "Acme",
        slug: "acme"
    })
    .await?;
    let without = result(app.command(SETUP).await.output());
    assert_eq!(without["studio"], Value::Null, "Studio is opt-in");
    let broker = "console studio broker (development)";
    assert_eq!(live_credentials(broker).await, 0);

    let first = app.command(&format!("{SETUP} --studio")).await;
    first.assert_successful();
    let first = result(first.output());
    let token = first["studio"]["brokerToken"].as_str().unwrap().to_owned();
    assert!(token.starts_with("efm_sb_"));
    assert_eq!(first["studio"]["tenantsEnabled"], 1);
    let tenants = ExternalTenant::query().get().await?;
    assert!(tenants.iter().all(|tenant| tenant.studio_enabled));

    let again = result(app.command(&format!("{SETUP} --studio")).await.output());
    assert_eq!(again["studio"]["brokerToken"], Value::Null, "the broker is kept");
    assert_eq!(live_credentials(broker).await, 1);

    let rotated = result(
        app.command(&format!("{SETUP} --studio --rotate-studio-broker"))
            .await
            .output(),
    );
    assert_ne!(rotated["studio"]["brokerToken"].as_str(), Some(token.as_str()));
    assert_eq!(live_credentials(broker).await, 1);
    Ok(())
}
