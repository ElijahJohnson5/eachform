use laravel::auth::Authenticated;
use laravel::inertia::{self, Page};
use laravel::prelude::*;
use serde::Serialize;

use crate::actions::{contracts, credentials};
use crate::http::handlers::console_nav;
use crate::http::web::{self, AppRef, EnvironmentRef, OrgContext};
use crate::models::User;

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ShowProps {
    pub org: OrgContext,
    pub app: AppRef,
    pub environment: EnvironmentRef,
    /// The environment's id, which signed installation indexes name and the SDK checks
    /// (`EACHFORM_ENVIRONMENT_ID`).
    pub environment_id: String,
    /// The control plane's own URL (`APP_URL`), which runtimes sync from.
    pub control_plane_url: String,
    pub active_contract: Option<String>,
    /// Prefixes of the environment's live runtime credentials; never the secrets.
    pub runtime_credentials: Vec<String>,
}

/// `GET /orgs/{org}/apps/{app}/environments/{environment}/guide`: copy-paste setup for the host
/// and its runtime sidecar. It holds no secret: credentials are shown once when issued.
pub async fn show(
    user: Authenticated<User>,
    Params((org, app, name)): Params<(String, String, String)>,
) -> laravel::Result<Page> {
    let (member, organization) = web::member(&user, &org).await?;
    let (application, environment) = member.environment(&app, &name).await?;
    let runtime_credentials = credentials::runtime_credentials(&environment)
        .await?
        .into_iter()
        .filter(|credential| credential.is_usable())
        .map(|credential| credential.prefix)
        .collect();

    console_nav::share(&member).await?;
    Ok(inertia::render(
        "environments/Guide",
        ShowProps {
            org: web::context(&member, &organization),
            app: AppRef::from(&application),
            control_plane_url: laravel::config().app.url.clone(),
            active_contract: contracts::active(&environment).await?.map(|contract| contract.digest),
            runtime_credentials,
            environment_id: environment.id.to_string(),
            environment: EnvironmentRef::from(&environment),
        },
    ))
}
