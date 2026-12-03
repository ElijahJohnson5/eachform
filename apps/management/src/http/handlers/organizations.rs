use laravel::auth::Authenticated;
use laravel::inertia::{self, Page};
use laravel::prelude::*;
use serde::Serialize;

use crate::models::{HostApplication, Organization, OrganizationPolicy, User};

/// Props of `resources/js/pages/organizations/Show.tsx`; keep its `Props` type in step.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ShowProps {
    pub organization: Organization,
    pub applications: Vec<HostApplication>,
    pub application_count: usize,
}

pub async fn show(user: Authenticated<User>, organization: Organization) -> laravel::Result<Page> {
    user.authorize(OrganizationPolicy::view, &organization).await?;

    let applications = HostApplication::query()
        .filter(HostApplication::organization_id.eq(organization.id))
        .order_by(HostApplication::slug.asc())
        .get()
        .await?;

    Ok(inertia::render(
        "organizations/Show",
        ShowProps {
            application_count: applications.len(),
            organization,
            applications,
        },
    ))
}
