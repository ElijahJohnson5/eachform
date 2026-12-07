//! `console:setup`: makes this control plane the provider of its own Console's features (plan
//! §5.1, D2, D7). Idempotent: every step reuses what an earlier run made.
//!
//! 1. The provider organization (`EACHFORM_CONSOLE_PROVIDER`, default `eachform`) with `--owner`
//!    as its owner.
//! 2. Its app (`EACHFORM_CONSOLE_APP_ID`, default `console`) and the environment this deployment
//!    serves (`EACHFORM_CONSOLE_ENVIRONMENT`, default `development`; only `production` is not a
//!    test environment).
//! 3. Every other organization mapped as a tenant (its UUID is the `tenantId`), or only the
//!    `--tenant` ones. Run it again after new organizations sign up.
//! 4. The Console's contract and catalog, exported from the same registrations the Console
//!    serves, registered and activated, and the environment's publish policy: Recommended, unless
//!    a person has saved another (`console_setup_policy.rs`).
//! 5. A runtime credential scoped to that environment, minted once (`--rotate-runtime-credential`
//!    replaces it). It never touches other credentials, such as `eachform:seed-dev`'s.
//! 6. The feature storage role (the user of `EACHFORM_STORAGE_DATABASE_URL`, default
//!    `eachform_storage`) with `CONNECT`, `USAGE` on the `eachform` schema and `SELECT, INSERT,
//!    UPDATE, DELETE` on `eachform.feature_storage`, nothing else (D7: never in default
//!    migrations, because creating a role needs `CREATEROLE`). Without that privilege it says
//!    what an administrator runs, and exits 1 after the other steps.
//!
//! 7. With `--studio` (DF-8b): a Studio broker for the environment, minted once
//!    (`--rotate-studio-broker` replaces it), and Studio on for the tenants this run mapped
//!    (`console_setup_studio.rs`).
//!
//! Every step goes through the Console's own actions (authorization as the owner, audit).

use laravel::console::{Console, command};
use laravel::model::create;
use serde_json::{Value, json};

use crate::actions::access::{Member, Trace};
use crate::actions::{catalogs, contracts, credentials, environments};
use crate::config::console_features::ConsoleFeatures;
use crate::console::{console_setup_policy, console_setup_studio, console_storage_role};
use crate::eachform::host;
use crate::models::{Credential, Environment, Membership, Organization, Role, User};
use crate::support::errors::RegistryError;

/// The lease of the Console's environment: one day, valid for test and production alike.
const LEASE_SECONDS: i64 = 86_400;
/// The password of an owner account created outside production (development only).
const DEV_PASSWORD: &str = "password";

/// Set up this control plane as the provider of the Console's own features.
#[command("console:setup")]
pub async fn console_setup(
    /// Email of the provider organization's owner. Outside production a missing account is
    /// created (password `password`); in production it must exist.
    #[arg(long)]
    owner: String,
    /// The provider organization's display name, when it is created.
    #[arg(long, default_value = "Eachform")]
    provider_name: String,
    /// Map only these organizations (slugs) as tenants; default every other organization.
    #[arg(long)]
    tenant: Vec<String>,
    /// Revoke the Console's runtime credential and mint a new one.
    #[arg(long)]
    rotate_runtime_credential: bool,
    /// Also set up Studio inside the Console: a Studio broker, and Studio on for the tenants.
    #[arg(long)]
    studio: bool,
    /// Revoke the Console's Studio broker and mint a new one (with --studio).
    #[arg(long)]
    rotate_studio_broker: bool,
    /// Print the result as one JSON line.
    #[arg(long)]
    json: bool,
    console: &mut Console,
) -> laravel::Result<u8> {
    let config = laravel::config().section::<ConsoleFeatures>().clone();
    let trace = Trace::new();
    let Some(user) = owner_account(&owner).await? else {
        console.error(format!(
            "No account {owner}: create it (or invite it) first, then run console:setup again."
        ));
        return Ok(1);
    };
    let (provider, member) = match provider(&config.provider, &provider_name, &user).await? {
        Ok(found) => found,
        Err(why) => {
            console.error(why);
            return Ok(1);
        }
    };
    let environment = app_and_environment(&member, &trace, &config).await?;
    let tenants = match map_tenants(&member, &trace, &config, &provider, &tenant).await? {
        Ok(tenants) => tenants,
        Err(why) => {
            console.error(why);
            return Ok(1);
        }
    };
    let contract = pin_contract(&member, &trace, &config).await?;
    let policy = console_setup_policy::recommend(&member, &trace, &config, &environment).await?;
    let token = runtime_credential(&member, &trace, &environment, rotate_runtime_credential).await?;
    let storage = console_storage_role::ensure(config.storage_database_url.as_deref()).await?;
    let studio = if studio {
        let broker = console_setup_studio::broker(&member, &trace, &environment, rotate_studio_broker).await?;
        let enabled =
            console_setup_studio::enable_tenants(&member, &trace, &config.app_id, &config.environment, &tenants)
                .await?;
        json!({ "brokerToken": broker, "tenantsEnabled": enabled })
    } else {
        Value::Null
    };

    let result = json!({
        "organization": provider.slug,
        "owner": user.email,
        "app": config.app_id,
        "environment": { "id": environment.id, "name": environment.name },
        "tenants": tenants,
        "contract": contract,
        "policy": policy,
        "runtimeToken": token,
        "studio": studio,
        "storage": storage.as_ref().map_or_else(|why| json!({ "error": why }), Clone::clone),
    });
    print(console, &result, json);
    match storage {
        Ok(_) => Ok(0),
        Err(why) => {
            console.error(why);
            Ok(1)
        }
    }
}

async fn owner_account(email: &str) -> laravel::Result<Option<User>> {
    if let Some(user) = User::first_where(User::email.eq(email)).await? {
        return Ok(Some(user));
    }
    if laravel::config().app.env.is_production() {
        return Ok(None);
    }
    let user = create!(User {
        name: "Console owner",
        email,
        email_verified_at: laravel::now(),
        password: DEV_PASSWORD,
    })
    .await?;
    Ok(Some(user))
}

/// The provider organization and its owner's membership; an error when the account belongs to
/// it with another role (setup never promotes anyone).
async fn provider(slug: &str, name: &str, user: &User) -> laravel::Result<Result<(Organization, Member), String>> {
    let organization = match Organization::first_where(Organization::slug.eq(slug)).await? {
        Some(organization) => organization,
        None => create!(Organization { name, slug }).await?,
    };
    let role = Membership::query()
        .filter(Membership::organization_id.eq(organization.id) & Membership::user_id.eq(user.id))
        .value(Membership::role)
        .await?;
    match role {
        Some(Role::Owner) => {}
        Some(_) => {
            return Ok(Err(format!(
                "{} belongs to `{slug}` but is not its owner; name an owner with --owner.",
                user.email
            )));
        }
        None => {
            create!(Membership {
                organization_id: organization.id,
                user_id: user.id,
                role: Role::Owner,
            })
            .await?;
        }
    }
    let member = Member::of(user, organization.id).await?;
    Ok(Ok((organization, member)))
}

async fn app_and_environment(member: &Member, trace: &Trace, config: &ConsoleFeatures) -> laravel::Result<Environment> {
    if member.application(&config.app_id).await.is_err() {
        environments::create_application(member, trace, "Console", &config.app_id).await?;
    }
    if let Ok((_, environment)) = member.environment(&config.app_id, &config.environment).await {
        return Ok(environment);
    }
    let is_test = config.environment != "production";
    environments::create(
        member,
        trace,
        &config.app_id,
        &config.environment,
        LEASE_SECONDS,
        is_test,
    )
    .await
}

/// Maps the tenant organizations; an error names a `--tenant` that does not exist.
async fn map_tenants(
    member: &Member,
    trace: &Trace,
    config: &ConsoleFeatures,
    provider: &Organization,
    only: &[String],
) -> laravel::Result<Result<Vec<Value>, String>> {
    let organizations = if only.is_empty() {
        Organization::query().get().await?
    } else {
        let found = Organization::query()
            .filter(Organization::slug.is_in(only.to_vec()))
            .get()
            .await?;
        if let Some(missing) = only.iter().find(|slug| !found.iter().any(|o| &o.slug == *slug)) {
            return Ok(Err(format!("No organization `{missing}`.")));
        }
        found
    };
    let mut mapped = Vec::new();
    for organization in organizations.iter().filter(|o| o.id != provider.id) {
        let external_id = organization.id.to_string();
        environments::map_tenant(
            member,
            trace,
            &config.app_id,
            &config.environment,
            &external_id,
            Some(&organization.name),
        )
        .await?;
        mapped.push(json!({ "organization": organization.slug, "tenantId": external_id }));
    }
    Ok(Ok(mapped))
}

/// Registers and activates the Console's contract and its catalog; returns their digests.
async fn pin_contract(member: &Member, trace: &Trace, config: &ConsoleFeatures) -> laravel::Result<Value> {
    let origins = config.origins(&laravel::config().app.url);
    let server =
        host::build(host::builder(&config.app_id, &config.environment, &origins)).map_err(RegistryError::invalid)?;
    let contract = server
        .export_contract()
        .map_err(|error| RegistryError::invalid(error.to_string()))?;
    let catalog = server
        .export_catalog()
        .map_err(|error| RegistryError::invalid(error.to_string()))?;
    let (app, environment) = (config.app_id.as_str(), config.environment.as_str());
    contracts::register(member, trace, app, environment, contract.canonical_json.as_bytes()).await?;
    catalogs::register(member, trace, app, environment, catalog.canonical_json.as_bytes()).await?;
    contracts::activate(member, trace, app, environment, &contract.digest).await?;
    Ok(json!({ "digest": contract.digest, "catalog": catalog.digest }))
}

/// The environment's runtime credential: minted when there is none (or on rotation), so a
/// running runtime keeps its token across runs. The token is returned only when minted.
async fn runtime_credential(
    member: &Member,
    trace: &Trace,
    environment: &Environment,
    rotate: bool,
) -> laravel::Result<Option<String>> {
    let name = format!("console runtime ({})", environment.name);
    let live = Credential::query()
        .filter(
            Credential::name.eq(name.as_str())
                & Credential::environment_id.eq(environment.id)
                & Credential::revoked_at.is_null(),
        )
        .get()
        .await?;
    if !live.is_empty() && !rotate {
        return Ok(None);
    }
    for credential in live {
        credentials::revoke(member, trace, credential.id).await?;
    }
    let issued = credentials::issue_runtime(member, trace, environment, &name).await?;
    Ok(Some(issued.token))
}

fn print(console: &mut Console, result: &Value, json: bool) {
    if json {
        console.line(result.to_string());
        return;
    }
    let text = |value: &Value| value.as_str().unwrap_or_default().to_owned();
    console.info(format!(
        "The Console's features come from `{}`, app `{}`, environment `{}`.",
        text(&result["organization"]),
        text(&result["app"]),
        text(&result["environment"]["name"]),
    ));
    let tenants = result["tenants"].as_array().map_or(0, Vec::len);
    console.line(format!(
        "Tenants mapped: {tenants}. Contract: {}.",
        text(&result["contract"]["digest"])
    ));
    console.line(console_setup_policy::describe(&result["policy"]));
    console.line(format!(
        "EACHFORM_CONSOLE_ENVIRONMENT_ID={}",
        text(&result["environment"]["id"])
    ));
    match result["runtimeToken"].as_str() {
        Some(token) => {
            console.line(format!("EACHFORM_CONSOLE_RUNTIME_TOKEN={token}"));
            console.line("Shown once: give it to the Console's runtime (eachform-runtime --credential-file).");
        }
        None => console.line("The runtime credential exists and was kept (--rotate-runtime-credential replaces it)."),
    }
    let storage = &result["storage"];
    if let Some(role) = storage["role"].as_str() {
        console.line(format!(
            "Feature storage: role `{role}` {} and granted eachform.feature_storage only.",
            if storage["created"] == true {
                "created"
            } else {
                "exists"
            }
        ));
    }
    if let Some(password) = storage["password"].as_str() {
        console.line(format!("EACHFORM_STORAGE_PASSWORD={password}"));
        console.line(
            "Shown once: EACHFORM_STORAGE_DATABASE_URL is DATABASE_URL with this role and password (same host, database and TLS parameters).",
        );
    }
    if let Some(studio) = result["studio"].as_object() {
        console.line(format!(
            "Studio: on for {} tenant(s).",
            studio.get("tenantsEnabled").and_then(Value::as_u64).unwrap_or(0)
        ));
        match studio.get("brokerToken").and_then(Value::as_str) {
            Some(token) => {
                console.line(format!("EACHFORM_CONSOLE_STUDIO_BROKER_TOKEN={token}"));
                console.line("Shown once: give it to the Console's Studio relay (docs/dogfood/console-studio.md).");
            }
            None => console.line("The Studio broker exists and was kept (--rotate-studio-broker replaces it)."),
        }
    }
    console.line(
        "Next: start the runtime, then set EACHFORM_CONSOLE_FEATURES=on, EACHFORM_CONSOLE_RUNTIME_URL, _KEY_ID and _SECRET, EACHFORM_CONSOLE_ENVIRONMENT_ID and EACHFORM_STORAGE_DATABASE_URL, and restart (docs/dogfood/console-host.md).",
    );
}
