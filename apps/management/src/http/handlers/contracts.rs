use laravel::auth::Authenticated;
use laravel::inertia::{self, Page};
use laravel::prelude::*;
use laravel::str::Uuid;
use laravel::time::Timestamp;
use serde::Serialize;
use serde_json::Value;

use crate::actions::access::Trace;
use crate::actions::contracts;
use crate::http::handlers::console_nav;
use crate::http::web::{self, AppRef, EnvironmentRef, OrgContext};
use crate::models::{ContractSnapshot, User};
use crate::support::errors::OrNotFound;

#[laravel::input]
#[validate(authenticated)]
#[derive(Debug)]
pub struct NewContract {
    /// The contract bundle's JSON text, as `eachform contracts export` writes it.
    #[validate(required, max_length(1_048_576))]
    bundle: String,
}

/// A registered contract snapshot without its bundle.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ContractSummary {
    pub id: Uuid,
    pub digest: String,
    pub protocol_version: i32,
    pub active: bool,
    pub registered_at: Timestamp,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct IndexProps {
    pub org: OrgContext,
    pub app: AppRef,
    pub environment: EnvironmentRef,
    pub contracts: Vec<ContractSummary>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ShowProps {
    pub org: OrgContext,
    pub app: AppRef,
    pub environment: EnvironmentRef,
    pub contract: ContractSummary,
    pub bundle: Value,
}

/// `GET …/environments/{environment}/contracts`: registered snapshots, the active one marked.
pub async fn index(
    user: Authenticated<User>,
    Params((org, app, name)): Params<(String, String, String)>,
) -> laravel::Result<Page> {
    let (member, organization) = web::member(&user, &org).await?;
    let (application, environment) = member.environment(&app, &name).await?;
    let contracts = contracts::list(&environment)
        .await?
        .into_iter()
        .map(|snapshot| summary(&snapshot, environment.active_contract_id))
        .collect();

    console_nav::share(&member).await?;
    Ok(inertia::render(
        "contracts/Index",
        IndexProps {
            org: web::context(&member, &organization),
            app: AppRef::from(&application),
            environment: EnvironmentRef::from(&environment),
            contracts,
        },
    ))
}

/// `POST …/environments/{environment}/contracts` (engineers and owners): registers a bundle.
/// Nothing is activated implicitly.
pub async fn store(
    user: Authenticated<User>,
    Params((org, app, name)): Params<(String, String, String)>,
    Valid(form): Valid<NewContract>,
) -> laravel::Result<Redirect> {
    let (member, _) = web::member(&user, &org).await?;
    let (snapshot, created) = web::on_field(
        contracts::register(&member, &Trace::new(), &app, &name, form.bundle.as_bytes()).await,
        "bundle",
    )?;
    let message = if created {
        "Contract registered. Activate it to build and install against it."
    } else {
        "This contract was already registered."
    };
    inertia::flash("toast", message)?;
    Ok(Redirect::to(format!(
        "/orgs/{org}/apps/{app}/environments/{name}/contracts/{}",
        snapshot.digest
    )))
}

/// `GET …/environments/{environment}/contracts/{digest}`: slots, hooks, resources, actions,
/// permissions and schemas of one snapshot.
pub async fn show(
    user: Authenticated<User>,
    Params((org, app, name, digest)): Params<(String, String, String, String)>,
) -> laravel::Result<Page> {
    let (member, organization) = web::member(&user, &org).await?;
    let (application, environment) = member.environment(&app, &name).await?;
    let snapshot = contracts::find(&environment, &digest).await?.or_not_found()?;

    console_nav::share(&member).await?;
    Ok(inertia::render(
        "contracts/Show",
        ShowProps {
            org: web::context(&member, &organization),
            app: AppRef::from(&application),
            contract: summary(&snapshot, environment.active_contract_id),
            environment: EnvironmentRef::from(&environment),
            bundle: snapshot.bundle,
        },
    ))
}

fn summary(snapshot: &ContractSnapshot, active: Option<Uuid>) -> ContractSummary {
    ContractSummary {
        id: snapshot.id,
        digest: snapshot.digest.clone(),
        protocol_version: snapshot.protocol_version,
        active: active == Some(snapshot.id),
        registered_at: snapshot.created_at,
    }
}
