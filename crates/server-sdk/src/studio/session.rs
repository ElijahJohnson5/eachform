//! Who is using Studio, and a fresh single-use control-plane session for them: the TS relay's
//! `open`. The host's `resolve_author` decides from its own session (an administrator, and
//! whether they may draft and publish); the instance header catches a page rendered for another
//! tenant or actor; reading saved drafts re-checks `can_draft || can_publish`, drafting
//! `can_draft` and publishing `can_publish` now, whatever the page showed. Only then is the
//! broker token exchanged for a session token, bound to that tenant and actor.

use base64::Engine as _;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use bytes::Bytes;
use serde_json::json;
use sha2::{Digest as _, Sha256};

use super::StudioRelay;
use super::control_plane::Call;
use super::patterns::{is_bearer, is_opaque_id, text};
use super::reply::Failure;
use crate::browser::header_text;
use crate::context::TrustedContext;
use crate::effects::BoxFuture;
use crate::error::HostError;

/// The header a Studio page sends with the instance id it was rendered for.
pub const STUDIO_INSTANCE_HEADER: &str = "x-eachform-studio-instance";

/// Who is using Studio, as the host decides it on every request: the trusted context of a
/// currently authorized administrator, whether they may draft changes, and whether they may
/// publish and restore.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct StudioAuthor {
    pub context: TrustedContext,
    /// Whether this person may draft changes (start and continue conversations, edit, save).
    /// Without it, Studio shows what is live and its history, and the relay refuses every drafting
    /// request (403 `studio_drafter_required`), whatever the page showed. Saved drafts are still
    /// read by someone who may publish (D8: a publisher ships what a drafter saved).
    pub can_draft: bool,
    /// Whether this person may publish (make a change live for the organization) and restore.
    /// Re-checked by the relay on every build of a saved draft for publishing, publish, restore
    /// and turn-off/on (403 `studio_publisher_required`).
    pub can_publish: bool,
}

/// Resolves the Studio author of a browser request from the host's own session. `Ok(None)`
/// refuses Studio (403 `studio_author_required`); so does a context without the `admin` role.
///
/// A turn that outlives its request resolves the author again before each control-plane call,
/// from a body-less copy of the request: its URI, headers and extensions. A host adapter that
/// knows more than the request says (the organization it stripped from the path) puts it in an
/// extension, which a browser cannot set.
pub trait ResolveAuthor: Send + Sync {
    fn resolve_author<'a>(
        &'a self,
        request: &'a http::Request<Bytes>,
    ) -> BoxFuture<'a, Result<Option<StudioAuthor>, HostError>>;
}

impl<F> ResolveAuthor for F
where
    F: Fn(&http::Request<Bytes>) -> Result<Option<StudioAuthor>, HostError> + Send + Sync,
{
    fn resolve_author<'a>(
        &'a self,
        request: &'a http::Request<Bytes>,
    ) -> BoxFuture<'a, Result<Option<StudioAuthor>, HostError>> {
        let answer = self(request);
        Box::pin(std::future::ready(answer))
    }
}

/// The opaque id of a Studio page rendered for this tenant and actor (the TS SDK's
/// `studioInstanceFor`, the same bytes). It grants nothing.
#[must_use]
pub fn studio_instance_for(context: &TrustedContext) -> String {
    let input = serde_json::to_string(&json!([
        "eachform-studio-instance-v1",
        context.tenant_id,
        context.actor.id
    ]))
    .unwrap_or_default();
    URL_SAFE_NO_PAD.encode(Sha256::digest(input.as_bytes()))
}

/// A one-time session the relay opened for the author of a request.
#[derive(Debug, Clone)]
pub(crate) struct Session {
    pub(crate) context: TrustedContext,
    pub(crate) can_draft: bool,
    pub(crate) can_publish: bool,
    pub(crate) token: String,
}

/// A refused exchange: 403/404 mean the tenant is not enabled for Studio.
fn upstream_error(status: u16) -> Failure {
    if status == 403 || status == 404 {
        Failure::code(403, "studio_not_enabled")
    } else {
        Failure::unavailable()
    }
}

/// What a request needs of its author beyond using Studio at all.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Need {
    Author,
    /// Reads saved drafts: a drafter or a publisher.
    Reader,
    /// Drafts: starts, continues, edits and saves conversations.
    Drafter,
    /// Checks and publishes a saved draft, restores, turns features off and on.
    Publisher,
}

/// The author of `request` and a fresh session for them, or the answer that refuses it.
pub(crate) async fn open(
    relay: &StudioRelay,
    request: &http::Request<Bytes>,
    need: Need,
) -> Result<Session, Failure> {
    let author = relay
        .resolve_author
        .resolve_author(request)
        .await
        .map_err(|error| {
            tracing::warn!(detail = %error, "eachform.studio.resolve_author_failed");
            Failure::unavailable()
        })?;
    let Some(author) = author.filter(|author| {
        author
            .context
            .actor
            .roles
            .iter()
            .any(|role| role == "admin")
            && is_opaque_id(&author.context.tenant_id)
            && is_opaque_id(&author.context.actor.id)
    }) else {
        return Err(Failure::code(403, "studio_author_required"));
    };
    // Checked before the exchange: a page rendered for another tenant or actor causes no
    // session, lookup or write.
    if let Some(instance) = header_text(request.headers(), STUDIO_INSTANCE_HEADER)
        && instance != studio_instance_for(&author.context)
    {
        return Err(Failure::code(409, "studio_context_changed"));
    }
    if need == Need::Reader && !author.can_draft && !author.can_publish {
        return Err(Failure::code(403, "studio_publisher_required"));
    }
    if need == Need::Drafter && !author.can_draft {
        return Err(Failure::code(403, "studio_drafter_required"));
    }
    if need == Need::Publisher && !author.can_publish {
        return Err(Failure::code(403, "studio_publisher_required"));
    }
    let nonce = format!("{}{}", relay.ids.nonce(), relay.ids.nonce());
    let payload = json!({
        "tenantExternalId": author.context.tenant_id,
        "actorId": author.context.actor.id,
        "role": "admin",
        "nonce": nonce,
        "audience": "studio",
    });
    let broker = relay.control_plane.broker_token();
    let answer = relay
        .control_plane
        .send(
            relay.clock.as_ref(),
            Call::post("sessions", broker, &payload).capped(16 * 1024),
        )
        .await
        .map_err(|detail| {
            tracing::warn!(detail, "eachform.studio.control_plane_unreachable");
            Failure::unavailable()
        })?;
    if !answer.ok() {
        return Err(upstream_error(answer.status));
    }
    let token = answer
        .object()
        .and_then(|session| {
            text(&session, "token")
                .filter(|t| is_bearer(t))
                .map(str::to_owned)
        })
        .ok_or_else(Failure::unavailable)?;
    Ok(Session {
        context: author.context,
        can_draft: author.can_draft,
        can_publish: author.can_publish,
        token,
    })
}

/// A fresh session with the same need for the same tenant and actor as `context` (a turn's write
/// or a build: the host session may have changed meanwhile), or the failure the browser gets.
pub(crate) async fn reopen(
    relay: &StudioRelay,
    request: &http::Request<Bytes>,
    context: &TrustedContext,
    need: Need,
) -> Result<String, Failure> {
    let session = open(relay, request, need).await?;
    if session.context.tenant_id == context.tenant_id
        && session.context.actor.id == context.actor.id
    {
        Ok(session.token)
    } else {
        Err(Failure::code(409, "studio_context_changed"))
    }
}
