use laravel::auth::Authenticated;
use laravel::inertia::{self, Page};
use laravel::prelude::*;
use serde::Serialize;

use crate::actions::access::Member;
use crate::actions::environments;
use crate::http::handlers::console_nav;
use crate::http::web::{self, OrgContext};
use crate::models::{HostApplication, Organization, OrganizationPolicy, User};

/// Props of `resources/js/pages/organizations/Show.tsx`; keep its `Props` type in step.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ShowProps {
    pub org: OrgContext,
    pub organization: Organization,
    pub applications: Vec<HostApplication>,
    pub application_count: usize,
}

/// `GET /orgs/{org}`: the organization's applications.
pub async fn show(user: Authenticated<User>, Params(org): Params<String>) -> laravel::Result<Page> {
    let (member, organization) = web::member(&user, &org).await?;
    page(&member, organization).await
}

/// `GET /organizations/{id}`: the same page, addressed by id (Phase 0 route).
pub async fn show_by_id(user: Authenticated<User>, organization: Organization) -> laravel::Result<Page> {
    user.authorize(OrganizationPolicy::view, &organization).await?;
    let member = Member::of(&user, organization.id).await?;
    page(&member, organization).await
}

async fn page(member: &Member, organization: Organization) -> laravel::Result<Page> {
    let applications = environments::applications(member).await?;
    console_nav::share(member).await?;
    Ok(inertia::render(
        "organizations/Show",
        ShowProps {
            org: web::context(member, &organization),
            application_count: applications.len(),
            organization,
            applications,
        },
    ))
}
