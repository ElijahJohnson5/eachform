use laravel::auth::Authenticated;
use laravel::inertia::{self, Page};
use laravel::prelude::*;
use laravel::time::Timestamp;
use laravel::validation::invalid;
use serde::Serialize;

use crate::actions::access::Trace;
use crate::actions::{contracts, environments, snapshots};
use crate::http::handlers::console_nav;
use crate::http::web::{self, AppRef, EnvironmentRef, OrgContext};
use crate::models::{
    DEFAULT_LEASE_SECONDS, ExternalTenant, MAX_LEASE_SECONDS, MIN_LEASE_SECONDS, MIN_TEST_LEASE_SECONDS,
    RuntimeInstance, User,
};

#[laravel::input]
#[validate(authenticated)]
#[derive(Debug)]
pub struct NewEnvironment {
    #[validate(required, max_length(32))]
    name: String,
    lease_seconds: Option<i64>,
    #[serde(default)]
    is_test: bool,
}

/// The newest generation the control plane published (the desired state runtimes should reach).
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Generation {
    pub generation: i64,
    pub issued_at: Timestamp,
    pub not_after: Timestamp,
    pub reason: crate::models::PublishReason,
    pub contract_digest: String,
    pub snapshot_digest: String,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LeaseBounds {
    pub min: i64,
    pub max: i64,
    pub default: i64,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ShowProps {
    pub org: OrgContext,
    pub app: AppRef,
    pub environment: EnvironmentRef,
    pub active_contract: Option<String>,
    pub desired: Option<Generation>,
    pub pending_publications: u64,
    pub instances: Vec<RuntimeInstance>,
    pub tenants: Vec<ExternalTenant>,
    pub lease: LeaseBounds,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct IndexProps {
    pub org: OrgContext,
    pub app: AppRef,
    pub environments: Vec<EnvironmentRef>,
}

/// `GET /orgs/{org}/apps/{app}/environments`: the application's environments (settings).
pub async fn index(user: Authenticated<User>, Params((org, app)): Params<(String, String)>) -> laravel::Result<Page> {
    let (member, organization) = web::member(&user, &org).await?;
    let application = member.application(&app).await?;
    let environments = environments::list(&application).await?;
    console_nav::share(&member).await?;
    Ok(inertia::render(
        "environments/Index",
        IndexProps {
            org: web::context(&member, &organization),
            app: AppRef::from(&application),
            environments: environments.iter().map(EnvironmentRef::from).collect(),
        },
    ))
}

/// `POST /orgs/{org}/apps/{app}/environments` (owners).
pub async fn store(
    user: Authenticated<User>,
    Params((org, app)): Params<(String, String)>,
    Valid(form): Valid<NewEnvironment>,
) -> laravel::Result<Redirect> {
    let (member, _) = web::member(&user, &org).await?;
    if member.environment(&app, &form.name).await.is_ok() {
        invalid!(name => "This application already has an environment with this name.");
    }
    let lease = form.lease_seconds.unwrap_or(DEFAULT_LEASE_SECONDS);
    let environment = web::on_field(
        environments::create(&member, &Trace::new(), &app, &form.name, lease, form.is_test).await,
        "name",
    )?;
    inertia::flash("toast", format!("Environment {} created.", environment.name))?;
    Ok(Redirect::to(format!(
        "/orgs/{org}/apps/{app}/environments/{}",
        environment.name
    )))
}

/// `GET /orgs/{org}/apps/{app}/environments/{environment}`: runtime status, lease and tenants.
pub async fn show(
    user: Authenticated<User>,
    Params((org, app, name)): Params<(String, String, String)>,
) -> laravel::Result<Page> {
    let (member, organization) = web::member(&user, &org).await?;
    let (application, environment) = member.environment(&app, &name).await?;
    let active_contract = contracts::active(&environment).await?.map(|contract| contract.digest);
    let desired = snapshots::latest(&environment).await?.map(|snapshot| Generation {
        generation: snapshot.generation,
        issued_at: snapshot.issued_at,
        not_after: snapshot.not_after,
        reason: snapshot.reason,
        contract_digest: snapshot.contract_digest,
        snapshot_digest: snapshot.snapshot_digest,
    });
    let min = if environment.is_test {
        MIN_TEST_LEASE_SECONDS
    } else {
        MIN_LEASE_SECONDS
    };

    console_nav::share(&member).await?;
    Ok(inertia::render(
        "environments/Show",
        ShowProps {
            org: web::context(&member, &organization),
            app: AppRef::from(&application),
            active_contract,
            desired,
            pending_publications: snapshots::pending(&environment).await?,
            instances: environments::runtime_instances(&environment).await?,
            tenants: environments::tenants(&environment).await?,
            lease: LeaseBounds {
                min,
                max: MAX_LEASE_SECONDS,
                default: DEFAULT_LEASE_SECONDS,
            },
            environment: EnvironmentRef::from(&environment),
        },
    ))
}
