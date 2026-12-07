//! The trusted context of a Console request: from the session's user and their membership of
//! the organization the URL names, never from anything else the browser sends. The tenant is
//! the organization's UUID; the actor is the user id with their membership role.
//!
//! The SDK resolves the context after its own browser checks, so a request that fails them is
//! refused the same way whoever sent it. A guest is `401`. A signed-in user who is not a member
//! of the organization (or names none, or one that does not exist) is marked an outsider: the
//! adapter answers the uniform `404` in place of the SDK's `401`, and the runtime is never
//! called for them.

use std::sync::atomic::{AtomicBool, Ordering};

use bytes::Bytes;
use eachform_server::{Actor, BoxFuture, HostError, ResolveContext, Resolved, TrustedContext};

use crate::actions::access::Member;
use crate::eachform::ConsoleSession;
use crate::eachform::studio::{author_context, can_author};
use crate::models::{Membership, Organization, Role, User};

/// One request's identity, read from the session before the SDK runs.
#[derive(Debug)]
pub struct SessionContext {
    user: Option<User>,
    organization: Option<String>,
    /// A Studio request: an author's context also carries `admin` (`eachform::studio`).
    studio: bool,
    outsider: AtomicBool,
}

impl SessionContext {
    /// `user` from the session; `organization` the slug the URL names, if any.
    pub fn new(user: Option<User>, organization: Option<String>) -> Self {
        Self {
            user,
            organization,
            studio: false,
            outsider: AtomicBool::new(false),
        }
    }

    /// For a request below `studio/`: the relay's live preview resolves the author's own
    /// context here and requires `admin`, which only an author's context carries.
    pub fn for_studio(mut self) -> Self {
        self.studio = true;
        self
    }

    /// Whether a signed-in user asked about an organization they are not a member of.
    pub fn is_outsider(&self) -> bool {
        self.outsider.load(Ordering::Relaxed)
    }

    async fn resolve_member(&self) -> laravel::Result<Option<Resolved<ConsoleSession>>> {
        let Some(user) = &self.user else {
            return Ok(None);
        };
        let membership = match &self.organization {
            Some(slug) => membership(user, slug).await?,
            None => None,
        };
        let Some((member, organization)) = membership else {
            self.outsider.store(true, Ordering::Relaxed);
            return Ok(None);
        };
        if self.studio && can_author(member.role) {
            return Ok(Some(Resolved {
                context: author_context(&member),
                host: ConsoleSession { member, organization },
            }));
        }
        Ok(Some(resolved(member, organization)))
    }
}

impl ResolveContext<ConsoleSession> for SessionContext {
    fn resolve<'a>(
        &'a self,
        _request: &'a http::Request<Bytes>,
    ) -> BoxFuture<'a, Result<Option<Resolved<ConsoleSession>>, HostError>> {
        Box::pin(async move { self.resolve_member().await.map_err(|error| error.to_string().into()) })
    }
}

/// What the SDK's server-side calls (pages, regions, menus) take for a member.
pub fn resolved(member: Member, organization: Organization) -> Resolved<ConsoleSession> {
    Resolved {
        context: trusted(&member),
        host: ConsoleSession { member, organization },
    }
}

/// The user's membership of the organization `slug`; `None` for a non-member or no such
/// organization alike.
pub async fn membership(user: &User, slug: &str) -> laravel::Result<Option<(Member, Organization)>> {
    membership_of(user.id, slug).await
}

/// [`membership`] by user id.
pub async fn membership_of(user_id: i64, slug: &str) -> laravel::Result<Option<(Member, Organization)>> {
    let Some(organization) = Organization::first_where(Organization::slug.eq(slug)).await? else {
        return Ok(None);
    };
    let role = Membership::query()
        .filter(Membership::organization_id.eq(organization.id) & Membership::user_id.eq(user_id))
        .value(Membership::role)
        .await?;
    Ok(role.map(|role| {
        let member = Member {
            user_id,
            organization_id: organization.id,
            role,
            token: None,
        };
        (member, organization)
    }))
}

/// Tenant and actor of a member, as the runtime sees them.
pub fn trusted(member: &Member) -> TrustedContext {
    TrustedContext::new(
        member.organization_id.to_string(),
        Actor::new(member.user_id.to_string(), [role_name(member.role)]),
    )
}

pub const fn role_name(role: Role) -> &'static str {
    match role {
        Role::Owner => "owner",
        Role::Engineer => "engineer",
        Role::Publisher => "publisher",
        Role::Viewer => "viewer",
    }
}
