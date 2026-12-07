use laravel::inertia::{self, Props, props};
use laravel::prelude::*;
use serde::Serialize;

use eachform_server::{NavigationMenu, studio_instance_for};

use crate::config::console_features::ConsoleFeatures;
use crate::eachform::context::membership_of;
use crate::eachform::host::BASE_PATH;
use crate::eachform::{layout, studio};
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
    /// Studio for this member (D8), while it is on: `None` for viewers and without Studio.
    studio: Option<SharedStudio>,
}

/// Where Studio's relay is for this organization, the instance the page is rendered for (the
/// relay refuses a page rendered for another organization or user), and what this member may
/// do: draft (owners, engineers: the Customize launcher) and publish (publishers too).
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct SharedStudio {
    endpoint: String,
    instance: String,
    can_author: bool,
    can_publish: bool,
    /// Studio's page mode, under the organization's settings.
    page: String,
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
        studio: shared_studio(user, slug, &base).await,
    })
}

async fn shared_studio(user: &User, slug: &str, base: &str) -> Option<SharedStudio> {
    if !studio::is_on() {
        return None;
    }
    let (member, _) = membership_of(user.id, slug).await.ok().flatten()?;
    if !studio::can_publish(member.role) {
        return None;
    }
    Some(SharedStudio {
        endpoint: format!("{base}/studio"),
        instance: studio_instance_for(&studio::author_context(&member)),
        can_author: studio::can_author(member.role),
        can_publish: true,
        page: format!("/orgs/{slug}/customize"),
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
