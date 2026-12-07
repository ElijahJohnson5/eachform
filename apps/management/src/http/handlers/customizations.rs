//! `GET /orgs/{org}/customize`: Studio's page mode under the organization's settings (DF-8b).
//! There for owners and engineers (who draft) and publishers (who publish, restore and turn
//! features off or on), while Studio is on; everyone else gets the Console's ordinary 404. The
//! page itself is the browser's: it talks to the relay at the endpoint the shared props name.

use laravel::auth::Authenticated;
use laravel::inertia::{self, Page};
use laravel::prelude::*;
use serde::Serialize;

use crate::eachform::studio;
use crate::http::handlers::console_nav;
use crate::http::web::{self, OrgContext};
use crate::models::User;

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ShowProps {
    pub org: OrgContext,
}

pub async fn show(user: Authenticated<User>, Params(org): Params<String>) -> laravel::Result<Page> {
    let (member, organization) = web::member(&user, &org).await?;
    if !studio::is_on() || !studio::can_publish(member.role) {
        return Err(laravel::abort(404));
    }
    console_nav::share(&member).await?;
    Ok(inertia::render(
        "customize/Show",
        ShowProps {
            org: web::context(&member, &organization),
        },
    ))
}
