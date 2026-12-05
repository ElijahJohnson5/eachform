//! The apps and environments a CLI token can see and, for owners with `apps:write`, create
//! (E7-d): what `eachform link` offers instead of asking for a slug nobody can see.

use laravel::str::Uuid;
use serde::{Deserialize, Serialize};

use crate::actions::access::{Member, Trace};
use crate::actions::environments;
use crate::models::{Ability, DEFAULT_LEASE_SECONDS, Environment, HostApplication, Organization, Role};
use crate::support::errors::{OrNotFound, RegistryError};

pub const MAX_BODY_BYTES: usize = 1024;

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct EnvironmentView {
    pub id: Uuid,
    pub name: String,
    pub is_test: bool,
    pub lease_seconds: i64,
}

impl From<&Environment> for EnvironmentView {
    fn from(environment: &Environment) -> Self {
        Self {
            id: environment.id,
            name: environment.name.clone(),
            is_test: environment.is_test,
            lease_seconds: environment.lease_seconds,
        }
    }
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AppView {
    pub slug: String,
    pub name: String,
    pub environments: Vec<EnvironmentView>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OrganizationRef {
    pub slug: String,
    pub name: String,
}

/// `GET /api/v1/apps`: the member's organization, role, whether it may create, and its apps.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Directory {
    pub organization: OrganizationRef,
    pub role: Role,
    pub can_create: bool,
    pub apps: Vec<AppView>,
}

/// `POST /api/v1/apps`.
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct NewApp {
    pub slug: String,
    #[serde(default)]
    pub name: Option<String>,
}

/// `POST /api/v1/apps/{app}/environments`. Environments made through the API are test
/// environments unless the caller says otherwise.
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct NewEnvironment {
    pub name: String,
    #[serde(default)]
    pub is_test: Option<bool>,
    #[serde(default)]
    pub lease_seconds: Option<i64>,
}

pub async fn directory(member: &Member) -> laravel::Result<Directory> {
    member.authorize(Ability::View)?;
    let organization = Organization::find(member.organization_id).await?.or_not_found()?;
    let mut apps = Vec::new();
    for application in environments::applications(member).await? {
        apps.push(app_view(&application).await?);
    }
    Ok(Directory {
        organization: OrganizationRef {
            slug: organization.slug,
            name: organization.name,
        },
        role: member.role,
        can_create: member.can(Ability::ManageEnvironments),
        apps,
    })
}

pub async fn app_view(application: &HostApplication) -> laravel::Result<AppView> {
    let environments = environments::list(application).await?;
    Ok(AppView {
        slug: application.slug.clone(),
        name: application.name.clone(),
        environments: environments.iter().map(EnvironmentView::from).collect(),
    })
}

/// One of the member's apps with its environments; 404 for other organizations' apps.
pub async fn show(member: &Member, app: &str) -> laravel::Result<AppView> {
    member.authorize(Ability::View)?;
    app_view(&member.application(app).await?).await
}

pub async fn create_app(member: &Member, trace: &Trace, new: &NewApp) -> laravel::Result<AppView> {
    member.authorize(Ability::ManageEnvironments)?;
    if member.application(&new.slug).await.is_ok() {
        return Err(RegistryError::conflict("An application with this slug exists."));
    }
    let name = new.name.as_deref().unwrap_or(&new.slug);
    let application = environments::create_application(member, trace, name, &new.slug).await?;
    app_view(&application).await
}

pub async fn create_environment(
    member: &Member,
    trace: &Trace,
    app: &str,
    new: &NewEnvironment,
) -> laravel::Result<EnvironmentView> {
    member.authorize(Ability::ManageEnvironments)?;
    if member.environment(app, &new.name).await.is_ok() {
        return Err(RegistryError::conflict(
            "This application already has an environment with this name.",
        ));
    }
    let environment = environments::create(
        member,
        trace,
        app,
        &new.name,
        new.lease_seconds.unwrap_or(DEFAULT_LEASE_SECONDS),
        new.is_test.unwrap_or(true),
    )
    .await?;
    Ok(EnvironmentView::from(&environment))
}
