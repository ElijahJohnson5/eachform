use laravel::console::{Console, command};
use laravel::model::{create, update};

use crate::actions::access::{Member, Trace};
use crate::actions::credentials::{self, Issued};
use crate::actions::environments;
use crate::console::seed_dev_app;
use crate::models::{Credential, CredentialKind, Membership, Organization, Role, Scope, User};

const ORGANIZATION: &str = "acme";
const APP: &str = "fieldservice";
const ENVIRONMENT: &str = "development";
const TENANTS: [&str; 2] = ["tenant-a", "tenant-b"];
const PASSWORD: &str = "password";

/// Seed a local development organization, users, app, environment and tenants, and print
/// fresh CLI, runtime and build-worker tokens. Safe to run again: data is reused, and the
/// tokens it minted before are revoked and replaced.
///
/// With `--app`, it provisions that app instead of the sample `fieldservice` (for `eachform dev
/// --local`): the environment (a test one), the tenant (mapped, Studio on) and only the tokens
/// asked for, printed as one JSON line with `--json`.
#[allow(clippy::too_many_arguments, clippy::fn_params_excessive_bools)]
#[command("eachform:seed-dev")]
pub async fn seed_dev(
    /// Lease of the development environment, in seconds (test environments allow >= 60).
    #[arg(long, default_value_t = 86_400)]
    lease_seconds: i64,
    /// Provision this app (its slug) instead of the sample `fieldservice`.
    #[arg(long)]
    app: Option<String>,
    /// The app's environment (with --app); created as a test environment.
    #[arg(long, default_value = "development")]
    environment: String,
    /// A host tenant id to map into the environment and opt in to Studio (with --app).
    #[arg(long)]
    tenant: Option<String>,
    /// Mint a runtime credential for the environment (with --app).
    #[arg(long)]
    runtime_credential: bool,
    /// Mint a Studio broker for the environment that may also report guard rollouts (with --app).
    #[arg(long)]
    studio_broker: bool,
    /// Mint a CLI token for the owner with every user scope (with --app).
    #[arg(long)]
    cli_token: bool,
    /// Mint a platform build-worker token (with --app).
    #[arg(long)]
    build_worker: bool,
    /// Print ids and tokens as one JSON line (with --app).
    #[arg(long)]
    json: bool,
    console: &mut Console,
) -> laravel::Result<u8> {
    if laravel::config().app.env.is_production() {
        console.error("Refusing to seed development data in production.");
        return Ok(1);
    }

    let organization = organization().await?;
    let mut members = Vec::new();
    for role in [Role::Owner, Role::Engineer, Role::Publisher, Role::Viewer] {
        members.push((role, member(&organization, role).await?));
    }
    let owner = members[0].1.clone();
    let trace = Trace::new();

    if let Some(app) = app {
        let target = seed_dev_app::Target {
            app,
            environment,
            tenant,
            lease_seconds,
            runtime_credential,
            studio_broker,
            cli_token,
            build_worker,
            json,
        };
        return seed_dev_app::seed(console, &organization, &owner, "owner@acme.test", &target).await;
    }

    if owner.application(APP).await.is_err() {
        environments::create_application(&owner, &trace, "Field Service", APP).await?;
    }
    let environment = match owner.environment(APP, ENVIRONMENT).await {
        Ok((_, mut environment)) => {
            if environment.lease_seconds != lease_seconds {
                update!(environment {
                    lease_seconds,
                    is_test: true
                })
                .await?;
            }
            environment
        }
        Err(_) => environments::create(&owner, &trace, APP, ENVIRONMENT, lease_seconds, true).await?,
    };
    for tenant in TENANTS {
        environments::map_tenant(&owner, &trace, APP, ENVIRONMENT, tenant, None).await?;
    }

    revoke_previous_seed_tokens().await?;
    let engineer = &members[1].1;
    let publisher = &members[2].1;
    let engineer_token = credentials::issue_user_token(
        engineer,
        &trace,
        "dev-seed engineer",
        &scopes(&["contracts:write", "drafts:write", "builds:write"]),
        None,
    )
    .await?;
    let publisher_token = credentials::issue_user_token(
        publisher,
        &trace,
        "dev-seed publisher",
        &scopes(&["contracts:write", "releases:approve", "installations:write"]),
        None,
    )
    .await?;
    // The owner may both register and activate, so `eachform contracts sync` works with one token.
    let owner_token = credentials::issue_user_token(&owner, &trace, "dev-seed owner", &all_user_scopes(), None).await?;
    let runtime_token = credentials::issue_runtime(&owner, &trace, &environment, "dev-seed runtime").await?;
    let worker_token = credentials::issue_build_worker(&trace, "dev-seed build worker").await?;

    console.info(format!(
        "Seeded organization `{ORGANIZATION}`, app `{APP}`, environment `{ENVIRONMENT}` ({}s lease), tenants {}.",
        environment.lease_seconds,
        TENANTS.join(", ")
    ));
    console.info(format!(
        "Users: {{owner,engineer,publisher,viewer}}@acme.test, password `{PASSWORD}`."
    ));
    console.warn("These tokens are shown once:");
    print(console, "EACHFORM_ENGINEER_TOKEN", &engineer_token);
    print(console, "EACHFORM_PUBLISHER_TOKEN", &publisher_token);
    print(console, "EACHFORM_OWNER_TOKEN", &owner_token);
    print(console, "EACHFORM_RUNTIME_TOKEN", &runtime_token);
    print(console, "EACHFORM_BUILD_WORKER_TOKEN", &worker_token);
    console.line(format!("EACHFORM_ENVIRONMENT_ID={}", environment.id));

    Ok(0)
}

async fn organization() -> laravel::Result<Organization> {
    if let Some(organization) = Organization::first_where(Organization::slug.eq(ORGANIZATION)).await? {
        return Ok(organization);
    }
    create!(Organization {
        name: "Acme Field Software",
        slug: ORGANIZATION,
    })
    .await
}

async fn member(organization: &Organization, role: Role) -> laravel::Result<Member> {
    let name = format!("{role:?}").to_lowercase();
    let email = format!("{name}@acme.test");
    let user = match User::first_where(User::email.eq(email.as_str())).await? {
        Some(user) => user,
        None => {
            create!(User {
                name: format!("Acme {name}"),
                email: email.as_str(),
                email_verified_at: laravel::now(),
                password: PASSWORD,
            })
            .await?
        }
    };
    let exists = Membership::query()
        .filter(Membership::organization_id.eq(organization.id) & Membership::user_id.eq(user.id))
        .exists()
        .await?;
    if !exists {
        create!(Membership {
            organization_id: organization.id,
            user_id: user.id,
            role,
        })
        .await?;
    }
    Member::of(&user, organization.id).await
}

async fn revoke_previous_seed_tokens() -> laravel::Result<()> {
    update!(Credential::query().filter(Credential::name.starts_with("dev-seed ") & Credential::revoked_at.is_null()) {
        revoked_at: laravel::now().timestamp(),
    })
    .await?;
    Ok(())
}

fn scopes(scopes: &[&str]) -> Vec<String> {
    scopes.iter().map(|scope| (*scope).to_owned()).collect()
}

fn all_user_scopes() -> Vec<String> {
    CredentialKind::UserToken
        .allowed_scopes()
        .iter()
        .map(|scope| Scope::as_str(*scope).to_owned())
        .collect()
}

fn print(console: &mut Console, name: &str, issued: &Issued) {
    console.line(format!("{name}={}", issued.token));
}
