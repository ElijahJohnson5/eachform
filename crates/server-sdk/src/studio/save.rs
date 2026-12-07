//! Control-plane calls of an authoring request or a turn (the TS relay's `studio-turn-save.ts`):
//! each on a fresh single-use session for the same tenant and actor, the tenant's conversation
//! loaded and checked, and a turn saved with its id. A save that lost compare-and-set
//! (`stale_draft`) is re-applied once onto the newer draft by the engine, or refused in words
//! the administrator can act on. Refusals keep the control plane's code and message.

use std::sync::Arc;

use bytes::Bytes;
use serde_json::{Map, Value};

use super::StudioRelay;
use super::checks::read_refusal;
use super::control_plane::{Answer, Call};
use super::conversation::read_conversation;
use super::engine::{self, Engine};
use super::reply::Failure;
use super::session::{Need, reopen};
use crate::context::TrustedContext;

type Object = Map<String, Value>;

/// A control-plane answer that is not 2xx: its refusal, a uniform 404, or unavailable.
pub(crate) fn failure_of(answer: &Answer) -> Failure {
    match answer.status {
        409 => read_refusal(answer.object().as_ref())
            .map_or_else(Failure::unavailable, |refusal| Failure::new(409, refusal)),
        404 => Failure::code(404, "not_found"),
        _ => Failure::unavailable(),
    }
}

/// The relay's calls for one authoring request, for the tenant and actor it was opened for. It
/// outlives the request when a model turn does (`Arc`, a copy of the request's headers).
pub(crate) struct TurnRelay {
    pub(crate) relay: Arc<StudioRelay>,
    pub(crate) context: TrustedContext,
    request: http::Request<Bytes>,
    /// What every later session of this request needs (a turn's saves: a drafter; a build: a
    /// publisher).
    need: Need,
}

impl std::fmt::Debug for TurnRelay {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("TurnRelay").finish_non_exhaustive()
    }
}

impl TurnRelay {
    /// Keeps the request's URI and headers only (a GET without a body), as the TS relay's
    /// detached sessions do.
    pub(crate) fn new(
        relay: &Arc<StudioRelay>,
        context: TrustedContext,
        request: &http::Request<Bytes>,
        need: Need,
    ) -> Self {
        let mut copy = http::Request::new(Bytes::new());
        *copy.uri_mut() = request.uri().clone();
        *copy.headers_mut() = request.headers().clone();
        *copy.extensions_mut() = request.extensions().clone();
        Self {
            relay: Arc::clone(relay),
            context,
            request: copy,
            need,
        }
    }

    pub(crate) fn engine(&self) -> Result<&Engine, Failure> {
        self.relay
            .engine
            .as_ref()
            .ok_or_else(|| Failure::code(404, "not_found"))
    }

    /// A fresh single-use session token for the same tenant and actor.
    pub(crate) async fn session(&self) -> Result<String, Failure> {
        reopen(&self.relay, &self.request, &self.context, self.need).await
    }

    /// One call with `token`: the answer, or unavailable when unreachable.
    pub(crate) async fn send(
        &self,
        token: &str,
        method: http::Method,
        path: &str,
        payload: Option<&Value>,
    ) -> Result<Answer, Failure> {
        let call = Call {
            method,
            path,
            token,
            payload,
            max_bytes: super::control_plane::MAX_CONVERSATION_BYTES,
        };
        self.relay
            .control_plane
            .send(self.relay.clock.as_ref(), call)
            .await
            .map_err(|detail| {
                tracing::warn!(detail, "eachform.studio.control_plane_unreachable");
                Failure::unavailable()
            })
    }

    /// A call on a fresh session: the answer's JSON object, or why not.
    pub(crate) async fn call(
        &self,
        method: http::Method,
        path: &str,
        payload: Option<&Value>,
    ) -> Result<Object, Failure> {
        let token = self.session().await?;
        let answer = self.send(&token, method, path, payload).await?;
        if !answer.ok() {
            return Err(failure_of(&answer));
        }
        answer.object().ok_or_else(Failure::unavailable)
    }

    /// The checked conversation of a 2xx answer, or why not.
    pub(crate) fn conversation_of(
        &self,
        answer: &Answer,
        id: Option<&str>,
    ) -> Result<Value, Failure> {
        if !answer.ok() {
            return Err(failure_of(answer));
        }
        read_conversation(answer.object().as_ref(), &self.context, id)
            .ok_or_else(Failure::unavailable)
    }

    /// The tenant's conversation `id`, checked.
    pub(crate) async fn load(&self, id: &str) -> Result<Value, Failure> {
        let answer = self
            .call(http::Method::GET, &format!("conversations/{id}"), None)
            .await?;
        read_conversation(Some(&answer), &self.context, Some(id)).ok_or_else(Failure::unavailable)
    }

    /// What the browser sees of a conversation (the engine lowers and re-checks its draft).
    pub(crate) async fn view(&self, conversation: &Value) -> Result<Value, Failure> {
        let relay = &self.relay;
        self.engine()?
            .view(relay.clock.as_ref(), relay.ids.as_ref(), conversation)
            .await
            .map_err(|detail| {
                tracing::warn!(detail, "eachform.studio.engine_failed");
                Failure::unavailable()
            })
    }

    async fn post(
        &self,
        conversation: &Value,
        save: &Object,
        turn_id: &str,
    ) -> Result<Value, Failure> {
        let mut body = save.clone();
        // A new feature's saves name no base: the control plane checks it still has none.
        if conversation.get("start").and_then(Value::as_str) == Some("blank") {
            body.insert("baseArtifactDigest".to_owned(), Value::Null);
        }
        body.insert("turnId".to_owned(), Value::String(turn_id.to_owned()));
        let id = conversation
            .get("id")
            .and_then(Value::as_str)
            .unwrap_or_default();
        let answer = self
            .call(
                http::Method::POST,
                &format!("conversations/{id}/turns"),
                Some(&Value::Object(body)),
            )
            .await?;
        read_conversation(Some(&answer), &self.context, Some(id)).ok_or_else(Failure::unavailable)
    }

    /// Saves `save` as turn `turn_id` (idempotent), rebasing it once when the draft moved.
    /// The saved conversation and the save that was stored.
    pub(crate) async fn save_turn(
        &self,
        conversation: &Value,
        save: Object,
        turn_id: &str,
    ) -> Result<(Value, Object), Failure> {
        let first = match self.post(conversation, &save, turn_id).await {
            Ok(saved) => return Ok((saved, save)),
            Err(failure) => failure,
        };
        if !first.code_is("stale_draft") {
            return Err(first);
        }
        let id = conversation
            .get("id")
            .and_then(Value::as_str)
            .unwrap_or_default();
        let fresh = self.load(id).await?;
        let relay = &self.relay;
        let rebased = self
            .engine()?
            .rebase(relay.clock.as_ref(), relay.ids.as_ref(), &fresh, &save)
            .await
            .map_err(|detail| {
                tracing::warn!(detail, "eachform.studio.engine_failed");
                Failure::unavailable()
            })?;
        let save = match rebased {
            engine::Answer::Save(save) => save,
            engine::Answer::Refuse(refusal) => return Err(Failure::new(409, refusal)),
        };
        let saved = self.post(&fresh, &save, turn_id).await?;
        Ok((saved, save))
    }
}
