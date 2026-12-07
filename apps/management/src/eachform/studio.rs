//! Studio inside the Console (DF-8b, D8, `docs/dogfood/console-studio.md`): the SDK's Studio
//! relay with the Console's own idea of who may author and who may publish.
//!
//! - **Who**: the session's user and their membership of the organization the URL names, never
//!   anything the browser says. The adapter strips `orgs/{org}` from the path, so it hands the
//!   relay a [`StudioCaller`] extension (user, organization, the request's Laravel context); a
//!   turn that outlives its request resolves the author again from it before each control-plane
//!   call, against the membership as it is then.
//! - **Authoring** (`authoring/…`, `drafts…`): owners and engineers. **Everything else**
//!   (capabilities, features, offers, publications, restore, turn off/on, rename): owners,
//!   engineers and publishers. `can_publish` is owners, engineers and publishers too, and the
//!   relay re-checks it on every publish, restore and turn off/on. Viewers get nothing.
//! - The relay needs the role `admin`; the context carries it **after** the membership role,
//!   which the Console's own authorizers keep checking (live preview reads as the member).
//! - A signed-in non-member, or an organization that does not exist, is marked an outsider so
//!   the adapter answers the uniform `404` in place of the relay's `403`.

use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};

use bytes::Bytes;
use eachform_server::{
    Actor, BoxFuture, HostError, ResolveAuthor, StudioAuthor, StudioAuthoringOptions, StudioControlPlane, StudioEngine,
    StudioOptions, TrustedContext,
};
use laravel::context::Context;

use crate::actions::access::Member;
use crate::config::console_features::ConsoleFeatures;
use crate::config::console_studio::{ConsoleStudio, StudioSettings};
use crate::eachform::context::{membership_of, role_name};
use crate::eachform::host::BASE_PATH;
use crate::models::Role;

/// The role the relay requires of every author (the control-plane session says it too).
const ADMIN: &str = "admin";

/// Who may open Studio and draft changes (D8).
pub const fn can_author(role: Role) -> bool {
    matches!(role, Role::Owner | Role::Engineer)
}

/// Who may publish, restore and turn features off or on (D8).
pub const fn can_publish(role: Role) -> bool {
    matches!(role, Role::Owner | Role::Engineer | Role::Publisher)
}

/// Whether Studio is on: Console features on and every Studio setting set (startup refuses a
/// half-configured Studio, so this is all a page needs to ask).
pub fn is_on() -> bool {
    let config = laravel::config();
    config.section::<ConsoleFeatures>().is_on()
        && config.section::<ConsoleStudio>().settings() == StudioSettings::Complete
}

/// The trusted context of a Studio author: the membership role, then `admin`.
pub fn author_context(member: &Member) -> TrustedContext {
    TrustedContext::new(
        member.organization_id.to_string(),
        Actor::new(member.user_id.to_string(), [role_name(member.role), ADMIN]),
    )
}

/// Whether the SDK path (`/api/eachform/studio/...`) is below `studio/`.
pub fn is_studio_path(path: &str) -> bool {
    path.strip_prefix(BASE_PATH)
        .and_then(|rest| rest.strip_prefix("/studio"))
        .is_some_and(|rest| rest.is_empty() || rest.starts_with('/'))
}

/// Whether a Studio path drafts (authoring conversations and drafts) rather than publishes.
fn is_authoring_path(path: &str) -> bool {
    let rest = path
        .strip_prefix(BASE_PATH)
        .and_then(|rest| rest.strip_prefix("/studio/"))
        .unwrap_or_default();
    let first = rest.split('/').next().unwrap_or_default();
    first == "authoring" || first == "drafts"
}

/// What the adapter knows of a Studio request's caller, as a request extension (a browser
/// cannot set one).
#[derive(Clone)]
pub struct StudioCaller {
    user_id: Option<i64>,
    organization: Option<String>,
    /// The request's Laravel context, for a turn's calls that run after the request is over.
    context: Option<Context>,
    outsider: Arc<AtomicBool>,
}

impl std::fmt::Debug for StudioCaller {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("StudioCaller")
            .field("user_id", &self.user_id)
            .field("organization", &self.organization)
            .finish_non_exhaustive()
    }
}

impl StudioCaller {
    /// The caller of the current request: `user_id` from the session, `organization` the slug
    /// the URL names.
    pub fn new(user_id: Option<i64>, organization: Option<String>) -> Self {
        Self {
            user_id,
            organization,
            context: Context::current(),
            outsider: Arc::new(AtomicBool::new(false)),
        }
    }

    /// Whether a signed-in user named an organization they are not a member of (or none).
    pub fn is_outsider(&self) -> bool {
        self.outsider.load(Ordering::Relaxed)
    }

    async fn member(&self) -> laravel::Result<Option<Member>> {
        let Some(user_id) = self.user_id else {
            return Ok(None);
        };
        let found = match &self.organization {
            Some(slug) => membership_of(user_id, slug).await?,
            None => None,
        };
        if found.is_none() {
            self.outsider.store(true, Ordering::Relaxed);
        }
        Ok(found.map(|(member, _)| member))
    }
}

/// The Console's `resolve_author`.
#[derive(Debug, Clone, Copy)]
pub struct ConsoleAuthor;

impl ConsoleAuthor {
    async fn author(caller: &StudioCaller, authoring: bool) -> laravel::Result<Option<StudioAuthor>> {
        let Some(member) = caller.member().await? else {
            return Ok(None);
        };
        let allowed = if authoring {
            can_author(member.role)
        } else {
            can_publish(member.role)
        };
        Ok(allowed.then(|| StudioAuthor {
            context: author_context(&member),
            can_draft: can_author(member.role),
            can_publish: can_publish(member.role),
        }))
    }
}

impl ResolveAuthor for ConsoleAuthor {
    fn resolve_author<'a>(
        &'a self,
        request: &'a http::Request<Bytes>,
    ) -> BoxFuture<'a, Result<Option<StudioAuthor>, HostError>> {
        Box::pin(async move {
            let Some(caller) = request.extensions().get::<StudioCaller>() else {
                return Ok(None);
            };
            let authoring = is_authoring_path(request.uri().path());
            let found = match (Context::current(), caller.context.clone()) {
                (Some(_), _) => Self::author(caller, authoring).await,
                (None, Some(context)) => context.scope(Self::author(caller, authoring)).await,
                (None, None) => return Ok(None),
            };
            found.map_err(|error| HostError::from(error.to_string()))
        })
    }
}

/// The relay's options from the Studio settings, or `None` when Studio is not set up at all.
/// `Err` names what a half-configured Studio is missing (never a value).
pub fn options(config: &ConsoleStudio, origins: &[String]) -> Result<Option<StudioOptions>, String> {
    match config.settings() {
        StudioSettings::Unset => return Ok(None),
        StudioSettings::Partial(missing) => {
            return Err(format!(
                "Studio is half-configured, {} missing. Set them all, or none to run without Studio",
                missing.join(", ")
            ));
        }
        StudioSettings::Complete => {}
    }
    let Some(origin) = origins.first() else {
        return Err("Studio needs the Console's origin (EACHFORM_CONSOLE_ALLOWED_ORIGINS, or APP_URL)".to_owned());
    };
    let text = |value: &Option<String>| value.as_deref().map(str::trim).unwrap_or_default().to_owned();
    Ok(Some(StudioOptions {
        allowed_origin: origin.clone(),
        control_plane: StudioControlPlane {
            url: text(&config.control_plane_url),
            broker_token: text(&config.broker_token),
            ca_file: config
                .ca_file
                .as_deref()
                .map(str::trim)
                .filter(|path| !path.is_empty())
                .map(Into::into),
        },
        resolve_author: Arc::new(ConsoleAuthor),
        authoring: Some(StudioAuthoringOptions {
            engine: StudioEngine::new(
                text(&config.engine_url),
                text(&config.engine_key_id),
                text(&config.engine_secret),
            ),
            features: None,
            blank: true,
        }),
        preview: true,
    }))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn studio_paths_and_what_they_need() {
        assert!(is_studio_path("/api/eachform/studio/capabilities"));
        assert!(is_studio_path("/api/eachform/studio"));
        assert!(!is_studio_path("/api/eachform/studios"));
        assert!(!is_studio_path("/api/eachform/slots"));
        assert!(is_authoring_path("/api/eachform/studio/authoring/conversations"));
        assert!(is_authoring_path("/api/eachform/studio/drafts"));
        assert!(!is_authoring_path("/api/eachform/studio/capabilities"));
        assert!(!is_authoring_path("/api/eachform/studio/offers/x/publication"));
    }

    #[test]
    fn d8_owners_and_engineers_author_publishers_also_publish() {
        let author: Vec<_> = [Role::Owner, Role::Engineer, Role::Publisher, Role::Viewer]
            .map(|role| (can_author(role), can_publish(role)))
            .into();
        assert_eq!(author, [(true, true), (true, true), (false, true), (false, false)]);
    }
}
