use laravel::auth::Authenticated;
use laravel::inertia::{self, Page};
use laravel::prelude::*;
use laravel::str::Uuid;
use serde::Serialize;

use crate::actions::console_reviews::{self, Inbox, ReviewDetail};
use crate::http::handlers::console_nav;
use crate::http::web::{self, AppRef, EnvironmentRef, OrgContext};
use crate::models::User;

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct IndexProps {
    pub org: OrgContext,
    pub app: AppRef,
    pub inbox: Inbox,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ShowProps {
    pub org: OrgContext,
    pub app: AppRef,
    pub environment: EnvironmentRef,
    pub detail: ReviewDetail,
}

/// `GET /orgs/{org}/apps/{app}/reviews`: tenant publication requests of every environment, the
/// waiting ones first.
pub async fn index(user: Authenticated<User>, Params((org, app)): Params<(String, String)>) -> laravel::Result<Page> {
    let (member, organization) = web::member(&user, &org).await?;
    let application = member.application(&app).await?;
    console_nav::share(&member).await?;
    Ok(inertia::render(
        "reviews/Index",
        IndexProps {
            org: web::context(&member, &organization),
            app: AppRef::from(&application),
            inbox: console_reviews::inbox(&member, &application).await?,
        },
    ))
}

/// `GET …/environments/{environment}/reviews/{id}`: one request, what it changes, its preview and
/// the digests an approval quotes. Another organization's or environment's id is not found.
pub async fn show(
    user: Authenticated<User>,
    Params((org, app, name, id)): Params<(String, String, String, Uuid)>,
) -> laravel::Result<Page> {
    let (member, organization) = web::member(&user, &org).await?;
    let (application, environment) = member.environment(&app, &name).await?;
    let detail = console_reviews::detail(&member, &app, &name, id).await?;
    console_nav::share(&member).await?;
    Ok(inertia::render(
        "reviews/Show",
        ShowProps {
            org: web::context(&member, &organization),
            app: AppRef::from(&application),
            environment: EnvironmentRef::from(&environment),
            detail,
        },
    ))
}
