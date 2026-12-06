use laravel::inertia::{self, Props, props};
use laravel::prelude::*;
use serde::Serialize;

use crate::config::console_features::ConsoleFeatures;
use crate::eachform::host::BASE_PATH;
use crate::models::{Membership, Organization, Role, User};

#[derive(Debug)]
pub struct HandleInertiaRequests;

/// Where the Console's own feature slots load from, on an organization's pages while Console
/// features are on (D7: `None` otherwise, and the page renders no slot).
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct SharedEachform {
    slot_endpoint: String,
}

/// The signed-in user, for the layout's user menu. Never more than these fields.
#[derive(Debug, Serialize)]
struct SharedUser {
    id: i64,
    name: String,
    email: String,
}

/// An organization the user belongs to, for the organization switcher.
#[derive(Debug, Serialize)]
struct SharedOrganization {
    slug: String,
    name: String,
    role: Role,
}

impl inertia::Middleware for HandleInertiaRequests {
    async fn share(&self, request: &Request) -> laravel::Result<Props> {
        let user: Option<User> = request.user().await?;
        let organizations = match &user {
            Some(user) => organizations_of(user).await?,
            None => Vec::new(),
        };

        Ok(props! {
            name => laravel::config().app.name.clone(),
            status => request.session().ok().and_then(|session| session.get::<String>("status")),
            auth => user.map(|user| SharedUser { id: user.id, name: user.name, email: user.email }),
            eachform => eachform(request.path(), &organizations),
            organizations,
        })
    }

    fn error_page(&self) -> Option<&str> {
        Some("Error")
    }
}

/// The slot endpoint of the organization the path names, if the user is a member. The route
/// checks membership again; this only keeps other organizations' endpoints off the page.
fn eachform(path: &str, organizations: &[SharedOrganization]) -> Option<SharedEachform> {
    if !laravel::config().section::<ConsoleFeatures>().is_on() {
        return None;
    }
    let slug = path.strip_prefix("/orgs/")?.split('/').next()?;
    organizations
        .iter()
        .any(|organization| organization.slug == slug)
        .then(|| SharedEachform {
            slot_endpoint: format!("{BASE_PATH}/orgs/{slug}/slots"),
        })
}

async fn organizations_of(user: &User) -> laravel::Result<Vec<SharedOrganization>> {
    let memberships = Membership::query()
        .filter(Membership::user_id.eq(user.id))
        .get()
        .await?;
    let organizations = Organization::query()
        .filter(Organization::id.is_in(memberships.iter().map(|m| m.organization_id).collect::<Vec<_>>()))
        .order_by(Organization::name.asc())
        .get()
        .await?;
    Ok(organizations
        .into_iter()
        .filter_map(|organization| {
            let role = memberships.iter().find(|m| m.organization_id == organization.id)?.role;
            Some(SharedOrganization {
                slug: organization.slug,
                name: organization.name,
                role,
            })
        })
        .collect())
}
