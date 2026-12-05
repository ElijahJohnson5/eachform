//! `eachform:seed-dev --app <slug>`: provisions one app for `eachform dev --local` (E7-d,
//! ADR-0034) through the same actions the Console uses (validation, authorization as the seeded
//! owner, audit, hashed tokens), and prints the ids and the tokens asked for. Development only:
//! the command refuses to run in production before it gets here.
//!
//! Data is created when missing and reused otherwise. A token is minted only when asked for; it
//! replaces (revokes) the earlier live credential of the same name, so the CLI asks only for the
//! tokens it lost and the others keep working.

use laravel::console::Console;
use laravel::model::update;
use serde_json::{Map, Value, json};

use crate::actions::access::{Member, Trace};
use crate::actions::credentials;
use crate::actions::{environments, studio};
use crate::models::{Credential, CredentialKind, Environment, Organization, Scope};

/// What to provision, from the command's flags.
#[derive(Debug)]
pub struct Target {
    pub app: String,
    pub environment: String,
    pub tenant: Option<String>,
    pub lease_seconds: i64,
    pub runtime_credential: bool,
    pub studio_broker: bool,
    pub cli_token: bool,
    pub build_worker: bool,
    pub json: bool,
}

/// The seeded owner's CLI token: every user scope, for a year.
const CLI_TOKEN_DAYS: i64 = 365;

pub async fn seed(
    console: &mut Console,
    organization: &Organization,
    owner: &Member,
    owner_email: &str,
    target: &Target,
) -> laravel::Result<u8> {
    let trace = Trace::new();
    if owner.application(&target.app).await.is_err() {
        environments::create_application(owner, &trace, &target.app, &target.app).await?;
    }
    let environment = match owner.environment(&target.app, &target.environment).await {
        Ok((_, environment)) => environment,
        Err(_) => {
            environments::create(
                owner,
                &trace,
                &target.app,
                &target.environment,
                target.lease_seconds,
                true,
            )
            .await?
        }
    };
    if let Some(tenant) = &target.tenant {
        environments::map_tenant(owner, &trace, &target.app, &target.environment, tenant, Some(tenant)).await?;
        studio::set_eligibility(owner, &trace, &target.app, &target.environment, tenant, true).await?;
    }

    let mut tokens = Map::new();
    let prefix = format!("dev-seed {}/{}", target.app, target.environment);
    if target.runtime_credential {
        let name = format!("{prefix} runtime");
        replace(&name).await?;
        let issued = credentials::issue_runtime(owner, &trace, &environment, &name).await?;
        tokens.insert("runtime".to_owned(), json!(issued.token));
    }
    if target.studio_broker {
        let name = format!("{prefix} studio broker");
        replace(&name).await?;
        let issued = credentials::issue_host_broker(owner, &trace, &environment, &name, true).await?;
        tokens.insert("studioBroker".to_owned(), json!(issued.token));
    }
    if target.cli_token {
        let name = "dev-seed cli";
        replace(name).await?;
        let scopes: Vec<String> = CredentialKind::UserToken
            .allowed_scopes()
            .iter()
            .map(|scope| Scope::as_str(*scope).to_owned())
            .collect();
        let issued = credentials::issue_user_token(owner, &trace, name, &scopes, Some(CLI_TOKEN_DAYS)).await?;
        tokens.insert("cli".to_owned(), json!(issued.token));
    }
    if target.build_worker {
        let name = "dev-seed build worker";
        replace(name).await?;
        let issued = credentials::issue_build_worker(&trace, name).await?;
        tokens.insert("buildWorker".to_owned(), json!(issued.token));
    }

    print(console, organization, owner_email, &environment, target, tokens)?;
    Ok(0)
}

/// Revokes the live credentials named `name` (the earlier seed's), before a new one is minted.
async fn replace(name: &str) -> laravel::Result<()> {
    update!(Credential::query().filter(Credential::name.eq(name) & Credential::revoked_at.is_null()) {
        revoked_at: laravel::now().timestamp(),
    })
    .await?;
    Ok(())
}

fn print(
    console: &mut Console,
    organization: &Organization,
    owner_email: &str,
    environment: &Environment,
    target: &Target,
    tokens: Map<String, Value>,
) -> laravel::Result<()> {
    if target.json {
        let document = json!({
            "seed": "eachform-dev",
            "organization": organization.slug,
            "owner": owner_email,
            "app": target.app,
            "environment": { "id": environment.id, "name": environment.name },
            "tenant": target.tenant.as_ref().map(|id| json!({ "externalId": id, "studioEnabled": true })),
            "tokens": tokens,
        });
        console.line(serde_json::to_string(&document)?);
        return Ok(());
    }
    console.info(format!(
        "Seeded {}/{} in organization `{}`{}.",
        target.app,
        target.environment,
        organization.slug,
        target
            .tenant
            .as_ref()
            .map_or_else(String::new, |tenant| format!(", tenant {tenant} (Studio on)"))
    ));
    console.line(format!("EACHFORM_ENVIRONMENT_ID={}", environment.id));
    for (name, token) in tokens {
        console.line(format!(
            "EACHFORM_{}_TOKEN={}",
            name.to_uppercase(),
            token.as_str().unwrap_or_default()
        ));
    }
    Ok(())
}
