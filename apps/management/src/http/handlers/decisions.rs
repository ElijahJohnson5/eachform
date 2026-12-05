use laravel::auth::Authenticated;
use laravel::inertia::{self, Page};
use laravel::prelude::*;
use laravel::str::Uuid;
use serde::Serialize;

use crate::actions::console_decisions::{self, DecisionDetail};
use crate::http::handlers::console_nav;
use crate::http::web::{self, AppRef, EnvironmentRef, OrgContext};
use crate::models::User;

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ShowProps {
    pub org: OrgContext,
    pub app: AppRef,
    pub environment: EnvironmentRef,
    pub detail: DecisionDetail,
}

/// `GET …/environments/{environment}/decisions/{id}`: one publish policy decision: who or what
/// decided, each change fact with the rule or floor that decided it, the policy revision, and the
/// request's other decisions. Another organization's or environment's id is not found.
pub async fn show(
    user: Authenticated<User>,
    Params((org, app, name, id)): Params<(String, String, String, Uuid)>,
) -> laravel::Result<Page> {
    let (member, organization) = web::member(&user, &org).await?;
    let (application, environment) = member.environment(&app, &name).await?;
    let detail = console_decisions::detail(&member, &app, &name, id).await?;
    console_nav::share(&member).await?;
    Ok(inertia::render(
        "decisions/Show",
        ShowProps {
            org: web::context(&member, &organization),
            app: AppRef::from(&application),
            environment: EnvironmentRef::from(&environment),
            detail,
        },
    ))
}
