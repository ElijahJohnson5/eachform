use laravel::auth::Authenticated;
use laravel::inertia::{self, Page};
use laravel::prelude::*;
use serde::Serialize;

use crate::actions::console_overview::{self, ActivityEntry};
use crate::http::handlers::console_nav;
use crate::http::web::{self, AppRef, OrgContext};
use crate::models::User;

/// Entries the activity page lists.
const ENTRIES: usize = 100;

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct IndexProps {
    pub org: OrgContext,
    pub app: AppRef,
    pub activity: Vec<ActivityEntry>,
}

/// `GET /orgs/{org}/apps/{app}/activity`: what tenants published, restored and asked for, and
/// what the provider refused, newest first.
pub async fn index(user: Authenticated<User>, Params((org, app)): Params<(String, String)>) -> laravel::Result<Page> {
    let (member, organization) = web::member(&user, &org).await?;
    let application = member.application(&app).await?;
    console_nav::share(&member).await?;
    Ok(inertia::render(
        "activity/Index",
        IndexProps {
            org: web::context(&member, &organization),
            app: AppRef::from(&application),
            activity: console_overview::activity(&member, &application, ENTRIES).await?,
        },
    ))
}
