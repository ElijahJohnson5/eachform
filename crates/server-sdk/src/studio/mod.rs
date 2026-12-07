//! The Studio relay (ADR-0019, ADR-0023, ADR-0044): `{base}/studio/...` on
//! [`crate::EachformServer::handle`], the browser-facing behavior of the TS SDK's
//! `createStudioHandlers`, held to the same conformance cases (`protocol/fixtures/host-sdk`).
//!
//! Everything that needs authority stays here, in the host: who the author is and whether they
//! may publish ([`ResolveAuthor`], re-checked on every publish), the same-origin checks, a fresh
//! single-use control-plane session per call, the conversation's tenant check, the turn lease and
//! the compare-and-set save, and live preview reads as the admin. Conversational authoring runs in
//! a separate engine process (`eachform authoring serve`, [`StudioEngine`]): it gets the checked
//! conversation and the admin's words, and answers with drafts the relay saves. It never sees a
//! token, a record or a preview's live data, and it cannot save or publish.
//!
//! Operations (below `studio/`), as the TS relay:
//!
//! - `GET capabilities`, `POST drafts`, `GET drafts/{id}`;
//! - publishing (`publishing.rs`): `GET features`, `GET offers/{id}/preview`,
//!   `POST offers/{id}/publication`, `GET publications/{id}`, `POST features/{slug}/rollback`,
//!   `…/turn-off`, `…/turn-on`, `…/name`;
//! - authoring (`authoring.rs`): `POST authoring/conversations` and below.

mod authoring;
mod bodies;
mod checks;
mod control_plane;
mod conversation;
mod engine;
mod patterns;
mod preview;
mod preview_relay;
mod publishing;
mod reply;
mod save;
mod saved_drafts;
mod session;
mod streams;
mod turns;

use std::collections::BTreeSet;
use std::sync::Arc;

use bytes::Bytes;
use serde_json::{Value, json};

pub use control_plane::StudioControlPlane;
pub use engine::StudioEngine;
pub(crate) use preview::{PreviewSource, ServerPreview};
pub(crate) use reply::Reply;
pub use session::{ResolveAuthor, STUDIO_INSTANCE_HEADER, StudioAuthor, studio_instance_for};

use self::bodies::{PublishingBody, is_empty_body, read_publishing_body};
use self::checks::{read_capabilities, read_draft, read_preview_data, read_refusal};
use self::control_plane::{Call, ControlPlane, MAX_RESPONSE_BYTES};
use self::engine::Engine;
use self::patterns::is_uuid;
use self::publishing::{accepts, publishing_operation};
use self::reply::{bad_request, code, not_found, object, respond, unavailable};
use self::streams::TurnStreams;
use crate::browser::header_text;
use crate::effects::{Clock, Ids};
use crate::error::ConfigError;

/// Conversational authoring through an engine process.
#[derive(Debug, Clone)]
pub struct StudioAuthoringOptions {
    /// The engine process (`eachform authoring serve`).
    pub engine: StudioEngine,
    /// The features the engine can refine (`None`: whatever the tenant has).
    pub features: Option<Vec<String>>,
    /// Whether admins may start something new (ADR-0033).
    pub blank: bool,
}

/// The `studio` setting of [`crate::EachformServerBuilder::studio`]: turns the relay on.
#[derive(Clone)]
pub struct StudioOptions {
    /// The origin Studio pages are served from (`https://app.example.com`).
    pub allowed_origin: String,
    pub control_plane: StudioControlPlane,
    /// Who is using Studio, from the host's own session, on every request (and again for each
    /// control-plane call of a turn that outlives its request).
    pub resolve_author: Arc<dyn ResolveAuthor>,
    pub authoring: Option<StudioAuthoringOptions>,
    /// Live read-only preview of drafts with the admin's data (E4), through this server's own
    /// surfaces, resources and access classes, when the control plane's policy allows it.
    pub preview: bool,
}

impl std::fmt::Debug for StudioOptions {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("StudioOptions")
            .field("allowed_origin", &self.allowed_origin)
            .field("control_plane", &self.control_plane)
            .field("authoring", &self.authoring)
            .field("preview", &self.preview)
            .finish_non_exhaustive()
    }
}

/// The relay of one server.
pub(crate) struct StudioRelay {
    origin: String,
    pub(crate) control_plane: ControlPlane,
    pub(crate) resolve_author: Arc<dyn ResolveAuthor>,
    pub(crate) engine: Option<Engine>,
    features: Option<Vec<String>>,
    blank: bool,
    preview: bool,
    pub(crate) streams: TurnStreams,
    /// Resources the capability catalog marks authorable (a live preview reads only those).
    pub(crate) authorable: BTreeSet<String>,
    pub(crate) clock: Arc<dyn Clock>,
    pub(crate) ids: Arc<dyn Ids>,
}

impl std::fmt::Debug for StudioRelay {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("StudioRelay")
            .field("origin", &self.origin)
            .field("control_plane", &self.control_plane)
            .field("engine", &self.engine)
            .finish_non_exhaustive()
    }
}

impl StudioRelay {
    /// The relay, with the host's contract and catalog digests the engine must be pinned to.
    pub(crate) fn new(
        options: StudioOptions,
        pins: (&str, &str),
        authorable: BTreeSet<String>,
        clock: Arc<dyn Clock>,
        ids: Arc<dyn Ids>,
    ) -> Result<Self, ConfigError> {
        if !crate::builder::is_origin(&options.allowed_origin) {
            return Err(ConfigError::new(
                "Invalid Studio origin or control plane configuration",
            ));
        }
        let control_plane = ControlPlane::resolve(&options.control_plane, None)?;
        let (contract, catalog) = pins;
        let host_pins = json!({ "catalog": catalog, "contract": contract });
        let (engine, features, blank) = match options.authoring {
            Some(authoring) => (
                Some(Engine::resolve(&authoring.engine, host_pins, None)?),
                authoring.features,
                authoring.blank,
            ),
            None => (None, None, false),
        };
        Ok(Self {
            origin: options.allowed_origin,
            control_plane,
            resolve_author: options.resolve_author,
            engine,
            features,
            blank,
            preview: options.preview,
            streams: TurnStreams::new(Arc::clone(&clock)),
            authorable,
            clock,
            ids,
        })
    }

    /// A random UUID (v4 layout) from the SDK's ids, for a turn the browser did not name.
    pub(crate) fn uuid(&self) -> String {
        let hex = self.ids.nonce();
        let hex = hex.get(..32).unwrap_or("00000000000000000000000000000000");
        let variant = match hex.get(16..17) {
            Some("0" | "4" | "8" | "c") => '8',
            Some("1" | "5" | "9" | "d") => '9',
            Some("2" | "6" | "a" | "e") => 'a',
            _ => 'b',
        };
        format!(
            "{}-{}-4{}-{variant}{}-{}",
            &hex[..8],
            &hex[8..12],
            &hex[13..16],
            &hex[17..20],
            &hex[20..32]
        )
    }
}

/// `x-eachform-request: 1`, no `authorization`, same-origin fetch metadata and the Studio
/// origin (or none, for a GET).
fn allowed_request(request: &http::Request<Bytes>, origin: &str) -> bool {
    let headers = request.headers();
    let site = header_text(headers, "sec-fetch-site");
    let supplied = header_text(headers, "origin");
    header_text(headers, "x-eachform-request").as_deref() == Some("1")
        && !headers.contains_key(http::header::AUTHORIZATION)
        && site.as_deref().is_none_or(|site| site == "same-origin")
        && match supplied {
            Some(supplied) => supplied == origin,
            None => request.method() == http::Method::GET,
        }
}

fn has_query(request: &http::Request<Bytes>) -> bool {
    request.uri().query().is_some_and(|query| !query.is_empty())
}

/// A control-plane answer that is not 2xx, off the session exchange.
fn upstream_error(status: u16) -> Reply {
    if status == 404 {
        not_found()
    } else {
        unavailable()
    }
}

enum Target {
    Capabilities,
    CreateDraft,
    Draft(String),
    Publishing(publishing::PublishingOperation),
}

fn target(method: &http::Method, segments: &[String]) -> Option<Target> {
    let get = *method == http::Method::GET;
    let post = *method == http::Method::POST;
    match segments {
        [only] if get && only == "capabilities" => Some(Target::Capabilities),
        [only] if post && only == "drafts" => Some(Target::CreateDraft),
        [drafts, id] if get && drafts == "drafts" && is_uuid(id) => Some(Target::Draft(id.clone())),
        _ => publishing_operation(method, segments).map(Target::Publishing),
    }
}

/// One Studio request (`segments` below `studio/`). Never fails.
pub(crate) async fn handle(
    relay: &Arc<StudioRelay>,
    request: &http::Request<Bytes>,
    segments: &[String],
    preview: &dyn PreviewSource,
) -> Reply {
    if !allowed_request(request, &relay.origin) {
        return code(403, "forbidden");
    }
    if let Some(operation) = authoring::operation(request.method(), segments) {
        if relay.engine.is_none() {
            return not_found();
        }
        if has_query(request) {
            return bad_request();
        }
        return authoring::handle(relay, request, operation, preview).await;
    }
    let Some(target) = target(request.method(), segments) else {
        return not_found();
    };
    if has_query(request) {
        return bad_request();
    }
    let publishing = match &target {
        Target::Publishing(operation) => Some(operation),
        _ => None,
    };
    let body_kind: Option<PublishingBody> = publishing.and_then(|operation| operation.body);
    let payload = match body_kind {
        Some(kind) => match read_publishing_body(request.headers(), request.body(), kind) {
            Some(payload) => Some(payload),
            None => return bad_request(),
        },
        None if is_empty_body(request.headers(), request.body()) => None,
        None => return bad_request(),
    };
    let need = match &target {
        Target::Publishing(operation) if operation.publishes => session::Need::Publisher,
        Target::CreateDraft => session::Need::Drafter,
        Target::Draft(_) => session::Need::Reader,
        _ => session::Need::Author,
    };
    let session = match session::open(relay, request, need).await {
        Ok(session) => session,
        Err(failure) => return failure.reply(),
    };
    let context = &session.context;
    let (method, path, max) = match &target {
        Target::Capabilities => (
            http::Method::GET,
            "capabilities".to_owned(),
            MAX_RESPONSE_BYTES,
        ),
        Target::CreateDraft => (http::Method::POST, "drafts".to_owned(), MAX_RESPONSE_BYTES),
        Target::Draft(id) => (
            http::Method::GET,
            format!("drafts/{id}"),
            MAX_RESPONSE_BYTES,
        ),
        Target::Publishing(operation) => (
            operation.method.clone(),
            operation.path.clone(),
            operation.max_response_bytes,
        ),
    };
    let call = Call {
        method,
        path: &path,
        token: &session.token,
        payload: payload.as_ref(),
        max_bytes: max,
    };
    let answer = match relay.control_plane.send(relay.clock.as_ref(), call).await {
        Ok(answer) => answer,
        Err(detail) => {
            tracing::warn!(detail, "eachform.studio.control_plane_unreachable");
            return unavailable();
        }
    };
    let created = if answer.status == 201 { 201 } else { 200 };
    if let Some(operation) = publishing {
        if answer.status == 409 {
            // A refusal is read within the default cap, as the TS relay does.
            let within = answer
                .body
                .as_ref()
                .is_some_and(|b| b.len() <= MAX_RESPONSE_BYTES);
            return match read_refusal(answer.object().filter(|_| within).as_ref()) {
                Some(refusal) => object(409, refusal),
                None => unavailable(),
            };
        }
        if !answer.ok() {
            return upstream_error(answer.status);
        }
        return match answer.object() {
            Some(body) if accepts(&operation.accepts, &body, context) => object(created, body),
            _ => unavailable(),
        };
    }
    if !answer.ok() {
        return upstream_error(answer.status);
    }
    let Some(body) = answer.object() else {
        return unavailable();
    };
    match &target {
        Target::Capabilities => {
            let Some(mut found) = read_capabilities(&body, context) else {
                return unavailable();
            };
            let authoring = match &relay.engine {
                Some(engine) => match engine
                    .describe(relay.clock.as_ref(), relay.ids.as_ref())
                    .await
                {
                    Ok(described) => Some(json!({
                        "features": relay.features,
                        "blank": relay.blank,
                        "places": described.places,
                    })),
                    Err(detail) => {
                        tracing::warn!(detail, "eachform.studio.engine_unavailable");
                        None
                    }
                },
                None => None,
            };
            let live = authoring.is_some()
                && relay.preview
                && read_preview_data(&body) == Some("live-read-only");
            found.insert("instance".to_owned(), json!(studio_instance_for(context)));
            found.insert("canDraft".to_owned(), json!(session.can_draft));
            found.insert("canPublish".to_owned(), json!(session.can_publish));
            found.insert("authoring".to_owned(), authoring.unwrap_or(Value::Null));
            found.insert(
                "preview".to_owned(),
                json!({ "data": if live { "live-read-only" } else { "synthetic" } }),
            );
            object(200, found)
        }
        Target::Draft(id) => match read_draft(&body) {
            Some(draft) if draft.get("draftId").and_then(Value::as_str) == Some(id) => {
                object(created, draft)
            }
            _ => unavailable(),
        },
        _ => match read_draft(&body) {
            Some(draft) => object(created, draft),
            None => unavailable(),
        },
    }
}

/// The 405 of a Studio path with a method other than GET and POST.
pub(crate) fn method_not_allowed() -> Reply {
    let mut reply = respond(405, &json!({ "error": "method_not_allowed" }));
    reply.headers_mut().insert(
        http::header::ALLOW,
        http::HeaderValue::from_static("GET, POST"),
    );
    reply
}

/// The answer when `studio` is not set: the same 404 as any unknown path.
pub(crate) fn not_configured() -> Reply {
    respond(404, &json!({ "error": "not_found" }))
}
