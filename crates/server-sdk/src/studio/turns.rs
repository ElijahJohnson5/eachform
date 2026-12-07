//! Studio turns with browser-made ids (E3-b, ADR-0029), as the TS relay's
//! `studio-turns-relay.ts`, with the model turn delegated to the engine process.
//!
//! A model turn is registered with the control plane as running under a lease this host renews
//! while it runs. It runs independently of the browser request (a spawned task): the engine's
//! events (`status`, `ops` with the provisional changes and preview) stream to the browser as
//! Server-Sent Events, then one of `saved`, `question`, `unsupported` or `error`. Stop ends the
//! turn on the control plane first, so a save already on its way is refused, then stops the
//! engine's turn. Only the relay saves: the engine's answer is a draft until the control plane
//! takes it with compare-and-set.

use std::sync::Arc;

use serde_json::{Map, Value, json};

use super::bodies::EditBody;
use super::checks::read_turn_status;
use super::engine::{self, POLL_WAIT_MS};
use super::reply::{Failure, Reply, object, respond};
use super::save::TurnRelay;
use super::streams::{Owner, TurnStream};
use crate::cancel::Cancellation;
use crate::effects::{Either, race};

type Object = Map<String, Value>;

/// Leases last two minutes on the control plane; renewed well before.
const RENEW_LEASE_MS: u64 = 30_000;
const STOPPED: &str = "Stopped. Studio didn\u{2019}t change your draft.";
const UNFINISHED: &str =
    "Studio couldn\u{2019}t finish that change, so nothing was saved. Try again.";

/// A model turn the browser named.
#[derive(Debug, Clone)]
pub(crate) struct ModelTurn {
    pub(crate) conversation: Value,
    pub(crate) message: String,
    pub(crate) expected_version: u64,
    pub(crate) turn_id: String,
    pub(crate) place: Option<String>,
    /// `Accept: text/event-stream`.
    pub(crate) streamed: bool,
    /// `Last-Event-ID`, when the browser re-sends the same turn.
    pub(crate) after: u64,
}

fn conversation_id(conversation: &Value) -> &str {
    conversation
        .get("id")
        .and_then(Value::as_str)
        .unwrap_or_default()
}

pub(crate) fn owner_of(turn: &TurnRelay, conversation: &str) -> Owner {
    Owner {
        tenant: turn.context.tenant_id.clone(),
        actor: turn.context.actor.id.clone(),
        conversation: conversation.to_owned(),
    }
}

/// Which outcome event a saved reply is.
fn outcome_of(kind: Option<&str>) -> &'static str {
    match kind {
        Some("clarification") => "question",
        Some("unsupported") => "unsupported",
        _ => "saved",
    }
}

/// The final event of a turn, as the JSON answer of a turn that was not streamed.
fn answer_of(stream: &TurnStream) -> Reply {
    let Some(outcome) = stream.outcome() else {
        return Failure::unavailable().reply();
    };
    if outcome.name != "error" {
        return respond(201, outcome.data.get("view").unwrap_or(&Value::Null));
    }
    let code = outcome.data.get("code").cloned().unwrap_or(Value::Null);
    if code == "studio_unavailable" {
        return respond(503, &json!({ "code": code }));
    }
    let mut body = Object::new();
    body.insert("code".to_owned(), code);
    if let Some(message) = outcome.data.get("message") {
        body.insert("message".to_owned(), message.clone());
    }
    object(409, body)
}

async fn lease(turn: &TurnRelay, path: &str, turn_id: &str) -> Result<Object, Failure> {
    let body = json!({ "kind": "model" });
    turn.call(
        http::Method::POST,
        &format!("{path}/turns/{turn_id}/lease"),
        Some(&body),
    )
    .await
}

async fn cancel(turn: &TurnRelay, path: &str, turn_id: &str) {
    let path = format!("{path}/turns/{turn_id}/cancellation");
    let _ignored = turn.call(http::Method::POST, &path, Some(&json!({}))).await;
}

/// How an engine turn ended.
pub(crate) enum EngineOutcome {
    Answer(engine::Answer),
    Stopped,
    Failed(String),
}

/// One engine turn: started, its events passed to `on_event` as they come, until it ends or
/// `abort` (then the engine's turn is stopped).
pub(crate) async fn engine_turn(
    turn: &TurnRelay,
    body: &Value,
    turn_id: &str,
    abort: &Cancellation,
    mut on_event: impl FnMut(&Object),
) -> EngineOutcome {
    let relay = &turn.relay;
    let (clock, ids) = (relay.clock.as_ref(), relay.ids.as_ref());
    let Ok(engine) = turn.engine() else {
        return EngineOutcome::Failed("no engine".to_owned());
    };
    match engine.start_turn(clock, ids, body).await {
        Ok(true) => {}
        Ok(false) => return EngineOutcome::Failed("engine busy".to_owned()),
        Err(detail) => return EngineOutcome::Failed(detail),
    }
    let mut after = 0;
    loop {
        let polled = match race(abort.cancelled(), engine.poll(clock, ids, turn_id, after)).await {
            Either::Left(()) => {
                engine.stop(clock, ids, turn_id).await;
                return EngineOutcome::Stopped;
            }
            Either::Right(Err(detail)) => return EngineOutcome::Failed(detail),
            Either::Right(Ok(polled)) => polled,
        };
        for event in &polled.events {
            after = event
                .get("id")
                .and_then(Value::as_u64)
                .unwrap_or(after)
                .max(after);
            on_event(event);
        }
        match polled.result {
            Some(Ok(answer)) => return EngineOutcome::Answer(answer),
            Some(Err(code)) if code == "stopped" && abort.is_cancelled() => {
                return EngineOutcome::Stopped;
            }
            Some(Err(code)) => return EngineOutcome::Failed(format!("engine turn {code}")),
            None => {}
        }
        // An engine that answers a poll at once without news is not hammered.
        if polled.events.is_empty() {
            clock
                .sleep_until(clock.deadline_ms() + POLL_WAIT_MS.min(250))
                .await;
        }
    }
}

/// The browser's event of an engine event, if it is well formed.
fn stream_event(turn_id: &str, event: &Object) -> Option<(&'static str, Object)> {
    let mut data = Object::new();
    data.insert("turnId".to_owned(), json!(turn_id));
    match event.get("kind").and_then(Value::as_str)? {
        "status" => {
            data.insert("text".to_owned(), json!(event.get("text")?.as_str()?));
            Some(("status", data))
        }
        "ops" => {
            let lines = event.get("lines")?.as_array()?;
            if !lines.iter().all(Value::is_string) {
                return None;
            }
            let preview = event.get("preview")?;
            if !(preview.is_null() || preview.is_object()) {
                return None;
            }
            data.insert("lines".to_owned(), Value::Array(lines.clone()));
            data.insert(
                "planDigest".to_owned(),
                json!(event.get("planDigest")?.as_str()?),
            );
            data.insert("preview".to_owned(), preview.clone());
            Some(("ops", data))
        }
        _ => None,
    }
}

fn error_event(stream: &Arc<TurnStream>, turn_id: &str, body: Object) {
    let mut data = Object::new();
    data.insert("turnId".to_owned(), json!(turn_id));
    data.extend(body);
    stream.emit("error", data);
}

fn texts(code: &str, message: &str) -> Object {
    let mut body = Object::new();
    body.insert("code".to_owned(), json!(code));
    body.insert("message".to_owned(), json!(message));
    body
}

async fn run(turn: Arc<TurnRelay>, model: ModelTurn, stream: Arc<TurnStream>) {
    let turn_id = model.turn_id.clone();
    let path = format!("conversations/{}", conversation_id(&model.conversation));
    let renewing = {
        let (turn, stream, path, turn_id) = (
            Arc::clone(&turn),
            Arc::clone(&stream),
            path.clone(),
            turn_id.clone(),
        );
        tokio::spawn(async move {
            loop {
                let clock = &turn.relay.clock;
                clock
                    .sleep_until(clock.deadline_ms() + RENEW_LEASE_MS)
                    .await;
                // Stopped or expired elsewhere: this turn can no longer be saved.
                if let Err(failure) = lease(&turn, &path, &turn_id).await
                    && failure.status == 409
                {
                    stream.abort.cancel();
                }
            }
        })
    };
    let mut status = Object::new();
    status.insert("turnId".to_owned(), json!(turn_id));
    status.insert(
        "text".to_owned(),
        json!("Studio is reading your draft\u{2026}"),
    );
    stream.emit("status", status.clone());
    let mut body = json!({
        "turnId": turn_id,
        "conversation": model.conversation,
        "message": model.message,
        "expectedVersion": model.expected_version,
    });
    if let (Some(place), Some(members)) = (&model.place, body.as_object_mut()) {
        members.insert("place".to_owned(), json!(place));
    }
    let outcome = engine_turn(&turn, &body, &turn_id, &stream.abort, |event| {
        if let Some((name, data)) = stream_event(&turn_id, event) {
            stream.emit(name, data);
        }
    })
    .await;
    let stopped = || stream.abort.is_cancelled();
    match outcome {
        EngineOutcome::Stopped => error_event(&stream, &turn_id, texts("stopped", STOPPED)),
        _ if stopped() => error_event(&stream, &turn_id, texts("stopped", STOPPED)),
        EngineOutcome::Failed(detail) => {
            tracing::warn!(detail, "eachform.studio.engine_failed");
            error_event(&stream, &turn_id, texts("studio_unavailable", UNFINISHED));
            cancel(&turn, &path, &turn_id).await;
        }
        EngineOutcome::Answer(engine::Answer::Refuse(refusal)) => {
            cancel(&turn, &path, &turn_id).await;
            error_event(&stream, &turn_id, refusal);
        }
        EngineOutcome::Answer(engine::Answer::Save(save)) => {
            status.insert("text".to_owned(), json!("Saving\u{2026}"));
            stream.emit("status", status);
            save_and_report(&turn, &model, &stream, save, &path).await;
        }
    }
    renewing.abort();
    stream.end();
}

async fn save_and_report(
    turn: &TurnRelay,
    model: &ModelTurn,
    stream: &Arc<TurnStream>,
    save: Object,
    path: &str,
) {
    let turn_id = &model.turn_id;
    let saved = turn.save_turn(&model.conversation, save, turn_id).await;
    let (conversation, save) = match saved {
        Ok(saved) => saved,
        Err(_) if stream.abort.is_cancelled() => {
            return error_event(stream, turn_id, texts("stopped", STOPPED));
        }
        Err(failure) => {
            let body = if failure.code_is("studio_unavailable") {
                texts("studio_unavailable", UNFINISHED)
            } else {
                failure.body
            };
            error_event(stream, turn_id, body);
            return cancel(turn, path, turn_id).await;
        }
    };
    match turn.view(&conversation).await {
        Ok(view) => {
            let kind = save
                .get("reply")
                .and_then(|reply| reply.get("kind"))
                .and_then(Value::as_str);
            let mut data = Object::new();
            data.insert("turnId".to_owned(), json!(turn_id));
            data.insert("view".to_owned(), view);
            stream.emit(outcome_of(kind), data);
        }
        Err(_) => {
            error_event(stream, turn_id, texts("studio_unavailable", UNFINISHED));
            cancel(turn, path, turn_id).await;
        }
    }
}

/// A model turn with an id: leased, then run in the background, streamed or answered once.
pub(crate) async fn model_turn(turn: Arc<TurnRelay>, model: ModelTurn) -> Reply {
    let streams = &turn.relay.streams;
    let id = conversation_id(&model.conversation).to_owned();
    let owner = owner_of(&turn, &id);
    // The same turn sent again (the answer was lost): its events, not a second turn.
    if let Some(running) = streams.find(&model.turn_id, &owner) {
        if model.streamed {
            return streams.response(&running, model.after);
        }
        running.ended().await;
        return answer_of(&running);
    }
    let path = format!("conversations/{id}");
    if let Err(failure) = lease(&turn, &path, &model.turn_id).await {
        if !failure.code_is("turn_saved") {
            return failure.reply();
        }
        // Saved by a host that no longer has its events: the conversation as it is.
        return match turn.load(&id).await {
            Ok(loaded) => match turn.view(&loaded).await {
                Ok(view) => respond(201, &view),
                Err(failure) => failure.reply(),
            },
            Err(failure) => failure.reply(),
        };
    }
    let Some(stream) = streams.open(&model.turn_id, owner) else {
        cancel(&turn, &path, &model.turn_id).await;
        return Failure::code(503, "studio_busy").reply();
    };
    let streamed = model.streamed;
    tokio::spawn(run(Arc::clone(&turn), model, Arc::clone(&stream)));
    if streamed {
        return turn.relay.streams.response(&stream, 0);
    }
    stream.ended().await;
    answer_of(&stream)
}

/// `GET …/turns/{turnId}`: where a turn is, and whether this host still streams its events.
pub(crate) async fn turn_status(turn: &TurnRelay, id: &str, turn_id: &str) -> Reply {
    let streaming = turn.relay.streams.find(turn_id, &owner_of(turn, id));
    let path = format!("conversations/{id}/turns/{turn_id}");
    let answer = match turn.call(http::Method::GET, &path, None).await {
        Ok(answer) => answer,
        Err(failure) if failure.status == 404 => {
            return respond(
                200,
                &json!({ "turnId": turn_id, "status": "missing", "streaming": false }),
            );
        }
        Err(failure) => return failure.reply(),
    };
    let Some(status) = read_turn_status(&answer, turn_id) else {
        return Failure::unavailable().reply();
    };
    respond(
        200,
        &json!({
            "turnId": turn_id,
            "kind": status.kind,
            "status": status.status,
            "failure": status.failure,
            "version": status.version,
            "streaming": streaming.is_some_and(|stream| !stream.done()),
        }),
    )
}

/// `GET …/turns/{turnId}/events`: reattach (404 when this host does not have the turn).
pub(crate) fn turn_events(turn: &TurnRelay, id: &str, turn_id: &str, after: u64) -> Reply {
    let streams = &turn.relay.streams;
    match streams.find(turn_id, &owner_of(turn, id)) {
        Some(stream) => streams.response(&stream, after),
        None => Failure::code(404, "not_streaming").reply(),
    }
}

/// `POST …/turns/{turnId}/stop`: ended on the control plane first, then here.
pub(crate) async fn stop_turn(turn: &TurnRelay, id: &str, turn_id: &str) -> Reply {
    let path = format!("conversations/{id}/turns/{turn_id}/cancellation");
    if let Err(failure) = turn.call(http::Method::POST, &path, Some(&json!({}))).await {
        return failure.reply();
    }
    if let Some(stream) = turn.relay.streams.find(turn_id, &owner_of(turn, id)) {
        stream.abort.cancel();
    }
    respond(
        200,
        &json!({ "turnId": turn_id, "status": "failed", "failure": "stopped" }),
    )
}

/// `POST …/ops`: a direct edit or an undo, saved as turn `turnId`.
pub(crate) async fn edit_turn(turn: &TurnRelay, conversation: &Value, body: EditBody) -> Reply {
    let id = conversation_id(conversation);
    let edit = match &body.edit {
        Ok(ops) => json!({ "ops": ops }),
        Err(undone) => {
            let path = format!("conversations/{id}/turns/{undone}");
            let answer = turn.call(http::Method::GET, &path, None).await;
            let status = match &answer {
                Ok(answer) => read_turn_status(answer, undone),
                Err(failure) if failure.status != 404 => return failure.reply(),
                Err(_) => None,
            };
            match status {
                Some(status) if status.status == "saved" && status.inverse.is_some() => json!({
                    "undo": { "turnId": undone, "inverse": status.inverse, "changes": status.changes }
                }),
                _ => {
                    return respond(
                        409,
                        &json!({
                            "code": "undo_unavailable",
                            "message": "That change can\u{2019}t be undone any more.",
                        }),
                    );
                }
            }
        }
    };
    let request = json!({
        "conversation": conversation,
        "expectedVersion": body.expected_version,
        "edit": edit,
    });
    let relay = &turn.relay;
    let engine = match turn.engine() {
        Ok(engine) => engine,
        Err(failure) => return failure.reply(),
    };
    let save = match engine
        .edit(relay.clock.as_ref(), relay.ids.as_ref(), &request)
        .await
    {
        Ok(engine::Answer::Save(save)) => save,
        Ok(engine::Answer::Refuse(refusal)) => return object(409, refusal),
        Err(detail) => {
            tracing::warn!(detail, "eachform.studio.engine_failed");
            return Failure::unavailable().reply();
        }
    };
    match turn.save_turn(conversation, save, &body.turn_id).await {
        Ok((saved, _)) => match turn.view(&saved).await {
            Ok(view) => respond(201, &view),
            Err(failure) => failure.reply(),
        },
        Err(failure) => failure.reply(),
    }
}
