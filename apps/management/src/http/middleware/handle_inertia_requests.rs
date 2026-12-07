use laravel::inertia::{self, Props, props};
use laravel::prelude::*;
use serde::Serialize;

use eachform_server::NavigationMenu;

use crate::config::console_features::ConsoleFeatures;
use crate::eachform::host::BASE_PATH;
use crate::eachform::layout;
use crate::models::{Membership, Organization, Role, User};

#[derive(Debug)]
pub struct HandleInertiaRequests;

/// The Console's own features on an organization's pages while Console features are on (D7:
/// `None` otherwise, and the page renders no slot and the rail its own menu): where slots and
/// pages load and submit, and the organization's main menu as its profile arranges it (`None`
/// on any failure: the rail's default).
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct SharedEachform {
    slot_endpoint: String,
    page_endpoint: String,
    page_submit_endpoint: String,
    page_base: String,
    menu: Option<NavigationMenu>,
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
        let shared_eachform = match &user {
            Some(user) => eachform(user, request.path(), &organizations).await,
            None => None,
        };

        Ok(props! {
            name => laravel::config().app.name.clone(),
            status => request.session().ok().and_then(|session| session.get::<String>("status")),
            auth => user.map(|user| SharedUser { id: user.id, name: user.name, email: user.email }),
            eachform => shared_eachform,
            organizations,
        })
    }

    fn error_page(&self) -> Option<&str> {
        Some("Error")
    }
}

/// The endpoints and menu of the organization the path names, if the user is a member. The
/// routes check membership again; this only keeps other organizations' endpoints off the page.
async fn eachform(user: &User, path: &str, organizations: &[SharedOrganization]) -> Option<SharedEachform> {
    if !laravel::config().section::<ConsoleFeatures>().is_on() {
        return None;
    }
    let slug = path.strip_prefix("/orgs/")?.split('/').next()?;
    if !organizations.iter().any(|organization| organization.slug == slug) {
        return None;
    }
    let base = format!("{BASE_PATH}/orgs/{slug}");
    Some(SharedEachform {
        slot_endpoint: format!("{base}/slots"),
        page_endpoint: format!("{base}/pages"),
        page_submit_endpoint: format!("{base}/page-submit"),
        page_base: format!("/orgs/{slug}/custom"),
        menu: layout::menu(user, slug).await,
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
