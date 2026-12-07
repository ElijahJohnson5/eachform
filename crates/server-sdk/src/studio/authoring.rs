//! Studio conversational authoring through the relay (ADR-0023), as the TS relay's
//! `studio-authoring-relay.ts`. The browser sends only an administrator's message and the
//! draft version it saw; the relay resolves the author (never from the browser), loads the
//! tenant's conversation from the control plane, asks the engine process for the turn, and
//! saves it back with compare-and-set. Model output can only become a draft.
//!
//! - `GET authoring/conversations`: the tenant's saved drafts waiting to be published
//!   (`saved_drafts.rs`);
//! - `POST authoring/conversations` `{ feature }` or `{ start: "blank", name? }`;
//! - `GET authoring/conversations/{id}`;
//! - `POST …/{id}/turns` `{ message, expectedVersion, turnId?, place? }` (`turns.rs`);
//! - `GET …/turns/{turnId}`, `GET …/turns/{turnId}/events`, `POST …/turns/{turnId}/stop`;
//! - `POST …/{id}/ops`, `POST …/{id}/candidates`, `POST …/{id}/preview` (`preview_relay.rs`).
//!
//! What each needs of its author is [`need`] (D8): a publisher who may not draft lists, opens,
//! checks and publishes saved drafts, and nothing else.

use std::sync::Arc;

use bytes::Bytes;
use serde_json::{Value, json};

use super::bodies::{AuthoringBody, AuthoringKind, read_authoring_body, read_edit_body};
use super::engine;
use super::patterns::is_uuid;
use super::preview::PreviewSource;
use super::reply::{Failure, Reply, bad_request, object, respond, unavailable};
use super::save::TurnRelay;
use super::saved_drafts::read_saved_drafts;
use super::turns::{
    EngineOutcome, ModelTurn, edit_turn, engine_turn, model_turn, stop_turn, turn_events,
    turn_status,
};
use super::{StudioRelay, preview_relay, session};
use crate::browser::header_text;
use crate::cancel::Cancellation;

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum Operation {
    List,
    Start,
    Show(String),
    Turn(String),
    Candidate(String),
    Edit(String),
    Preview(String),
    TurnStatus(String, String),
    TurnEvents(String, String),
    TurnStop(String, String),
}

/// The authoring operation of a browser request, or `None`.
pub(crate) fn operation(method: &http::Method, segments: &[String]) -> Option<Operation> {
    let at = |index: usize| segments.get(index).map(String::as_str);
    if at(0) != Some("authoring") || at(1) != Some("conversations") {
        return None;
    }
    let get = *method == http::Method::GET;
    let post = *method == http::Method::POST;
    if post && segments.len() == 2 {
        return Some(Operation::Start);
    }
    if get && segments.len() == 2 {
        return Some(Operation::List);
    }
    let id = at(2).filter(|id| is_uuid(id))?.to_owned();
    if let (Some("turns"), Some(turn_id)) = (at(3), at(4)) {
        if !is_uuid(turn_id) || segments.len() > 6 {
            return None;
        }
        let turn_id = turn_id.to_owned();
        return match at(5) {
            None if get => Some(Operation::TurnStatus(id, turn_id)),
            Some("events") if get => Some(Operation::TurnEvents(id, turn_id)),
            Some("stop") if post => Some(Operation::TurnStop(id, turn_id)),
            _ => None,
        };
    }
    match (segments.len(), at(3)) {
        (4, Some("ops")) if post => Some(Operation::Edit(id)),
        (4, Some("preview")) if post => Some(Operation::Preview(id)),
        (3, _) if get => Some(Operation::Show(id)),
        (4, Some("turns")) if post => Some(Operation::Turn(id)),
        (4, Some("candidates")) if post => Some(Operation::Candidate(id)),
        _ => None,
    }
}

/// What an authoring operation needs of its author: reading a conversation or the saved drafts
/// needs a drafter or a publisher; checking a saved draft for publishing (its build) needs a
/// publisher; everything that changes a draft or runs a model is drafting. A live preview needs a
/// reader for the saved draft and a drafter for a running turn (`preview_relay.rs`).
pub(crate) fn need(operation: &Operation) -> session::Need {
    match operation {
        Operation::List | Operation::Show(_) | Operation::Preview(_) => session::Need::Reader,
        Operation::Candidate(_) => session::Need::Publisher,
        Operation::Start
        | Operation::Turn(_)
        | Operation::Edit(_)
        | Operation::TurnStatus(..)
        | Operation::TurnEvents(..)
        | Operation::TurnStop(..) => session::Need::Drafter,
    }
}

/// Why a build of draft `version` would not be what the person saw, if it would not.
fn pin_refusal(conversation: &Value, version: u64) -> Option<Reply> {
    let saved = conversation
        .get("draft")
        .and_then(|draft| draft.get("version"))
        .and_then(Value::as_u64);
    let (code, message) = match saved {
        None => (
            "no_draft",
            "This conversation has no saved draft to publish.",
        ),
        Some(saved) if saved != version => (
            "stale_draft",
            "This draft changed after you opened it. Nothing was checked; review the latest draft, then publish it.",
        ),
        Some(_) => return None,
    };
    Some(respond(409, &json!({ "code": code, "message": message })))
}

/// `Last-Event-ID` of a browser reattaching to a turn's events (0: from the start).
fn last_event_id(request: &http::Request<Bytes>) -> u64 {
    header_text(request.headers(), "last-event-id")
        .map_or(Some(0), |value| {
            let value = value.trim();
            if value.is_empty() {
                Some(0)
            } else {
                value.parse::<u64>().ok()
            }
        })
        .filter(|value| *value <= super::patterns::MAX_SAFE)
        .unwrap_or(0)
}

fn wants_events(request: &http::Request<Bytes>) -> bool {
    header_text(request.headers(), "accept")
        .unwrap_or_default()
        .to_ascii_lowercase()
        .contains("text/event-stream")
}

/// One authoring request through the relay.
pub(crate) async fn handle(
    relay: &Arc<StudioRelay>,
    request: &http::Request<Bytes>,
    operation: Operation,
    preview: &dyn PreviewSource,
) -> Reply {
    if let Operation::Preview(id) = &operation {
        return preview_relay::preview_page(relay, request, id, preview).await;
    }
    let (headers, bytes) = (request.headers(), request.body());
    let bare = matches!(
        operation,
        Operation::List
            | Operation::Show(_)
            | Operation::TurnStatus(..)
            | Operation::TurnEvents(..)
            | Operation::TurnStop(..)
    );
    let edit = match &operation {
        Operation::Edit(_) => match read_edit_body(headers, bytes) {
            Some(edit) => Some(edit),
            None => return bad_request(),
        },
        _ => None,
    };
    let kind = match &operation {
        Operation::Start => Some(AuthoringKind::Start),
        Operation::Candidate(_) => Some(AuthoringKind::Candidate),
        Operation::Turn(_) => Some(AuthoringKind::Turn),
        _ => None,
    };
    let body = match kind {
        Some(kind) => match read_authoring_body(headers, bytes, kind) {
            Some(body) => Some(body),
            None => return bad_request(),
        },
        None => None,
    };
    if bare && !bytes.is_empty() {
        return bad_request();
    }
    let need = need(&operation);
    let session = match session::open(relay, request, need).await {
        Ok(session) => session,
        Err(failure) => return failure.reply(),
    };
    let turn = Arc::new(TurnRelay::new(
        relay,
        session.context.clone(),
        request,
        need,
    ));
    let token = session.token;
    match &operation {
        Operation::List => {
            let listed = match turn
                .send(&token, http::Method::GET, "conversations", None)
                .await
            {
                Ok(answer) => answer,
                Err(failure) => return failure.reply(),
            };
            if !listed.ok() {
                return if listed.status == 404 {
                    Failure::code(404, "not_found").reply()
                } else {
                    unavailable()
                };
            }
            return match read_saved_drafts(listed.object().as_ref(), &session.context) {
                Some(drafts) => respond(200, &drafts),
                None => unavailable(),
            };
        }
        Operation::TurnEvents(id, turn_id) => {
            return turn_events(&turn, id, turn_id, last_event_id(request));
        }
        Operation::TurnStatus(id, turn_id) => return turn_status(&turn, id, turn_id).await,
        Operation::TurnStop(id, turn_id) => return stop_turn(&turn, id, turn_id).await,
        _ => {}
    }
    let (clock, ids) = (relay.clock.as_ref(), relay.ids.as_ref());
    let Ok(engine) = turn.engine() else {
        return Failure::code(404, "not_found").reply();
    };
    if operation == Operation::Start {
        let what = match &body {
            Some(AuthoringBody::Feature(feature)) => json!({ "feature": feature }),
            Some(AuthoringBody::Blank(None)) => json!({ "start": "blank" }),
            Some(AuthoringBody::Blank(Some(name))) => json!({ "start": "blank", "name": name }),
            _ => return bad_request(),
        };
        let described = match engine.describe(clock, ids).await {
            Ok(described) => described,
            Err(detail) => {
                tracing::warn!(detail, "eachform.studio.engine_unavailable");
                return Failure::unavailable().reply();
            }
        };
        let mut payload = what;
        if let Some(members) = payload.as_object_mut() {
            members.insert(
                "catalogDigest".to_owned(),
                described.pins["catalog"].clone(),
            );
            members.insert(
                "contractDigest".to_owned(),
                described.pins["contract"].clone(),
            );
        }
        let created = turn
            .send(&token, http::Method::POST, "conversations", Some(&payload))
            .await
            .and_then(|answer| turn.conversation_of(&answer, None));
        return match created {
            Ok(created) => match turn.view(&created).await {
                Ok(view) => respond(201, &view),
                Err(failure) => failure.reply(),
            },
            Err(failure) => failure.reply(),
        };
    }
    let id = match &operation {
        Operation::Show(id)
        | Operation::Edit(id)
        | Operation::Candidate(id)
        | Operation::Turn(id) => id.clone(),
        _ => return bad_request(),
    };
    let path = format!("conversations/{id}");
    let loaded = turn
        .send(&token, http::Method::GET, &path, None)
        .await
        .and_then(|answer| turn.conversation_of(&answer, Some(&id)));
    let loaded = match loaded {
        Ok(loaded) => loaded,
        Err(failure) => return failure.reply(),
    };
    match (&operation, edit, body) {
        (Operation::Show(_), _, _) => match turn.view(&loaded).await {
            Ok(view) => respond(200, &view),
            Err(failure) => failure.reply(),
        },
        (Operation::Edit(_), Some(edit), _) => edit_turn(&turn, &loaded, edit).await,
        (Operation::Candidate(_), _, Some(AuthoringBody::Candidate(version))) => {
            candidate(&turn, &loaded, &path, version).await
        }
        (
            Operation::Turn(_),
            _,
            Some(AuthoringBody::Turn {
                message,
                expected_version,
                turn_id,
                place,
            }),
        ) => {
            // A place is only ever one the engine offers (the host's authorable slots).
            if let Some(place) = &place {
                match engine.describe(clock, ids).await {
                    Ok(described) if described.places.contains(place) => {}
                    Ok(_) => return bad_request(),
                    Err(_) => return Failure::unavailable().reply(),
                }
            }
            let model = ModelTurn {
                conversation: loaded,
                message,
                expected_version,
                turn_id: turn_id.unwrap_or_default(),
                place,
                streamed: wants_events(request),
                after: last_event_id(request),
            };
            if model.turn_id.is_empty() {
                unnamed_turn(&turn, model, &path).await
            } else {
                model_turn(Arc::clone(&turn), model).await
            }
        }
        _ => bad_request(),
    }
}

/// `POST …/candidates`: the engine's build input for the saved draft, sent on a fresh session.
async fn candidate(turn: &TurnRelay, loaded: &Value, path: &str, version: u64) -> Reply {
    // The build is of exactly the saved draft the person saw, checked here before anything else
    // (the engine and the control plane check it again).
    if let Some(refused) = pin_refusal(loaded, version) {
        return refused;
    }
    let relay = &turn.relay;
    let Ok(engine) = turn.engine() else {
        return Failure::code(404, "not_found").reply();
    };
    let prepared = engine
        .candidate(relay.clock.as_ref(), relay.ids.as_ref(), loaded, version)
        .await;
    let mut build = match prepared {
        Ok(engine::Answer::Save(build)) => build,
        Ok(engine::Answer::Refuse(refusal)) => return object(409, refusal),
        Err(detail) => {
            tracing::warn!(detail, "eachform.studio.engine_failed");
            return Failure::unavailable().reply();
        }
    };
    // A new feature's builds name no base: the control plane checks it still has none.
    if loaded.get("start").and_then(Value::as_str) == Some("blank") {
        build.insert("baseArtifactDigest".to_owned(), Value::Null);
    }
    let token = match turn.session().await {
        Ok(token) => token,
        Err(failure) => return failure.reply(),
    };
    let id = loaded.get("id").and_then(Value::as_str);
    let answered = turn
        .send(
            &token,
            http::Method::POST,
            &format!("{path}/candidates"),
            Some(&Value::Object(build)),
        )
        .await;
    let status = match &answered {
        Ok(answer) if answer.status == 201 => 201,
        _ => 200,
    };
    match answered.and_then(|answer| turn.conversation_of(&answer, id)) {
        Ok(built) => match turn.view(&built).await {
            Ok(view) => respond(status, &view),
            Err(failure) => failure.reply(),
        },
        Err(failure) => failure.reply(),
    }
}

/// A turn without an id (an older browser or a script): answered once, not leased or streamed.
/// The save still names a turn, made here: the control plane records each saved turn's batches.
async fn unnamed_turn(turn: &TurnRelay, model: ModelTurn, path: &str) -> Reply {
    let engine_turn_id = turn.relay.uuid();
    let mut body = json!({
        "turnId": engine_turn_id,
        "conversation": model.conversation,
        "message": model.message,
        "expectedVersion": model.expected_version,
    });
    if let (Some(place), Some(members)) = (&model.place, body.as_object_mut()) {
        members.insert("place".to_owned(), json!(place));
    }
    let never = Cancellation::new();
    let mut save = match engine_turn(turn, &body, &engine_turn_id, &never, |_| {}).await {
        EngineOutcome::Answer(engine::Answer::Save(save)) => save,
        EngineOutcome::Answer(engine::Answer::Refuse(refusal)) => return object(409, refusal),
        EngineOutcome::Stopped | EngineOutcome::Failed(_) => {
            return Failure::unavailable().reply();
        }
    };
    let token = match turn.session().await {
        Ok(token) => token,
        Err(failure) => return failure.reply(),
    };
    if model.conversation.get("start").and_then(Value::as_str) == Some("blank") {
        save.insert("baseArtifactDigest".to_owned(), Value::Null);
    }
    save.insert("turnId".to_owned(), json!(turn.relay.uuid()));
    let id = model.conversation.get("id").and_then(Value::as_str);
    let saved = turn
        .send(
            &token,
            http::Method::POST,
            &format!("{path}/turns"),
            Some(&Value::Object(save)),
        )
        .await
        .and_then(|answer| turn.conversation_of(&answer, id));
    match saved {
        Ok(saved) => match turn.view(&saved).await {
            Ok(view) => respond(201, &view),
            Err(failure) => failure.reply(),
        },
        Err(failure) => failure.reply(),
    }
}
