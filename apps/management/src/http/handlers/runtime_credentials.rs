use laravel::auth::Authenticated;
use laravel::inertia::{self, Page};
use laravel::prelude::*;
use serde::Serialize;

use crate::actions::access::{Member, Trace};
use crate::actions::credentials;
use crate::http::handlers::tokens::IssuedToken;
use crate::http::web::{self, AppRef, EnvironmentRef, OrgContext};
use crate::models::{Credential, Environment, HostApplication, Organization, User};

#[laravel::input]
#[validate(authenticated)]
#[derive(Debug)]
pub struct NewRuntimeCredential {
    #[validate(required, max_length(100))]
    name: String,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct IndexProps {
    pub org: OrgContext,
    pub app: AppRef,
    pub environment: EnvironmentRef,
    pub credentials: Vec<Credential>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub issued: Option<IssuedToken>,
}

/// `GET /orgs/{org}/apps/{app}/environments/{environment}/credentials`: runtime credentials by
/// prefix, scopes and use. Build-worker credentials are platform-wide (no organization), so an
/// organization owner must not mint them: operators do, on the console (`adaptive:seed-dev`).
pub async fn index(
    user: Authenticated<User>,
    Params((org, app, name)): Params<(String, String, String)>,
) -> laravel::Result<Page> {
    let (member, organization) = web::member(&user, &org).await?;
    let (application, environment) = member.environment(&app, &name).await?;
    page(&member, &organization, &application, &environment, None).await
}

/// `POST /orgs/{org}/apps/{app}/environments/{environment}/credentials` (owners): mints a
/// runtime credential, shown once in this response.
pub async fn store(
    user: Authenticated<User>,
    Params((org, app, name)): Params<(String, String, String)>,
    Valid(form): Valid<NewRuntimeCredential>,
) -> laravel::Result<Page> {
    let (member, organization) = web::member(&user, &org).await?;
    let (application, environment) = member.environment(&app, &name).await?;
    let issued = web::on_field(
        credentials::issue_runtime(&member, &Trace::new(), &environment, &form.name).await,
        "name",
    )?;
    Ok(
        page(&member, &organization, &application, &environment, Some(issued.into()))
            .await?
            .encrypt_history(true),
    )
}

async fn page(
    member: &Member,
    organization: &Organization,
    application: &HostApplication,
    environment: &Environment,
    issued: Option<IssuedToken>,
) -> laravel::Result<Page> {
    Ok(inertia::render(
        "environments/Credentials",
        IndexProps {
            org: web::context(member, organization),
            app: AppRef::from(application),
            environment: EnvironmentRef::from(environment),
            credentials: credentials::runtime_credentials(environment).await?,
            issued,
        },
    ))
}
