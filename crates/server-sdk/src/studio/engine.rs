//! The relay's client of the authoring engine process (`eachform authoring serve`, ADR-0044):
//! every call signed with the runtime's HMAC scheme and every answer's MAC verified before it is
//! parsed (`runtime::call_runtime`), each with a deadline. The engine gets the checked
//! conversation, the administrator's message and edit operations, never a token, a record or
//! live preview data. Its pins must be this host's own contract and catalog digests, or Studio
//! authoring is unavailable (an engine started for another app never drafts here).

use std::sync::{Arc, Mutex};

use bytes::Bytes;
use serde_json::{Map, Value, json};

use super::checks::read_refusal;
use super::patterns::{count, is_place};
use crate::effects::{Clock, Ids};
use crate::error::ConfigError;
use crate::runtime::{
    CallOptions, ResolvedRuntime, RuntimeConfig, Transport, call_runtime, resolve_runtime,
};

/// Most bytes of an engine answer (a view with its preview, a build's source bundle).
const MAX_ANSWER_BYTES: usize = 8 * 1024 * 1024;
const CALL_TIMEOUT_MS: u64 = 15_000;
/// The engine holds a poll at most this long; the relay polls again.
pub(crate) const POLL_WAIT_MS: u64 = 20_000;

/// How to reach the authoring engine process.
#[derive(Clone)]
pub struct StudioEngine {
    /// Its origin, e.g. `http://127.0.0.1:8790`.
    pub url: String,
    /// The key id it knows this host's secret under (`EACHFORM_AUTHORING_KEYS`).
    pub key_id: String,
    /// The shared secret, lower-case hex of at least 32 bytes.
    pub secret: String,
    /// Allow plain `http` to a host that is not loopback (messages then travel in clear).
    pub allow_insecure_remote: bool,
}

impl StudioEngine {
    /// An engine at `url` with this key.
    pub fn new(
        url: impl Into<String>,
        key_id: impl Into<String>,
        secret: impl Into<String>,
    ) -> Self {
        Self {
            url: url.into(),
            key_id: key_id.into(),
            secret: secret.into(),
            allow_insecure_remote: false,
        }
    }
}

impl std::fmt::Debug for StudioEngine {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("StudioEngine")
            .field("url", &self.url)
            .field("key_id", &self.key_id)
            .field("secret", &"<redacted>")
            .finish_non_exhaustive()
    }
}

/// What the engine says of itself.
#[derive(Debug, Clone)]
pub(crate) struct Described {
    pub(crate) pins: Value,
    pub(crate) places: Vec<String>,
}

/// An engine answer to a turn, an edit or a rebase.
#[derive(Debug, Clone)]
pub(crate) enum Answer {
    Save(Map<String, Value>),
    Refuse(Map<String, Value>),
}

/// A turn's state as the engine reports it.
#[derive(Debug, Clone)]
pub(crate) struct Polled {
    pub(crate) events: Vec<Map<String, Value>>,
    /// `None` while it runs; `Some(Err(code))` when it failed (`stopped`, `timeout`, …).
    pub(crate) result: Option<Result<Answer, String>>,
}

pub(crate) struct Engine {
    runtime: ResolvedRuntime,
    host_pins: Value,
    described: Mutex<Option<Described>>,
}

impl std::fmt::Debug for Engine {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Engine")
            .field("runtime", &self.runtime)
            .finish_non_exhaustive()
    }
}

/// Why an engine call gave nothing usable (logged, never shown).
pub(crate) type EngineError = String;

fn answer_of(value: Option<&Value>) -> Result<Answer, EngineError> {
    let answer = value.and_then(Value::as_object).ok_or("no answer")?;
    let member = |name: &str| answer.get(name).and_then(Value::as_object).cloned();
    match answer.get("kind").and_then(Value::as_str) {
        Some("save") => member("save")
            .map(Answer::Save)
            .ok_or_else(|| "no save".into()),
        // A build input (`candidate`) is carried as a save.
        Some("build") => member("build")
            .map(Answer::Save)
            .ok_or_else(|| "no build".into()),
        Some("refuse") => read_refusal(member("refusal").as_ref())
            .map(Answer::Refuse)
            .ok_or_else(|| "malformed refusal".into()),
        _ => Err("unknown answer kind".into()),
    }
}

impl Engine {
    pub(crate) fn resolve(
        config: &StudioEngine,
        host_pins: Value,
        transport: Option<Arc<dyn Transport>>,
    ) -> Result<Self, ConfigError> {
        let runtime = RuntimeConfig {
            url: config.url.clone(),
            key_id: config.key_id.clone(),
            secret: config.secret.clone(),
            allow_insecure_remote: config.allow_insecure_remote,
            ca_file: None,
        };
        let runtime = resolve_runtime(&runtime, transport)
            .map_err(|e| ConfigError::new(format!("studio engine: {e}")))?;
        Ok(Self {
            runtime,
            host_pins,
            described: Mutex::new(None),
        })
    }

    async fn call(
        &self,
        clock: &dyn Clock,
        ids: &dyn Ids,
        method: http::Method,
        path: &str,
        body: Option<&Value>,
        timeout_ms: u64,
    ) -> Result<Map<String, Value>, EngineError> {
        let body = match body {
            Some(value) => Some(Bytes::from(
                serde_json::to_vec(value).map_err(|e| e.to_string())?,
            )),
            None => None,
        };
        let answer = call_runtime(
            &self.runtime,
            clock,
            ids,
            CallOptions {
                method,
                path,
                body,
                signed: true,
                deadline: clock.deadline_ms() + timeout_ms,
                max_response_bytes: MAX_ANSWER_BYTES,
            },
        )
        .await
        .map_err(|failure| {
            let code = failure.runtime_error.unwrap_or_default();
            format!(
                "{path} {}: {} {code}",
                failure.kind.as_str(),
                failure.detail
            )
        })?;
        match serde_json::from_slice::<Value>(&answer) {
            Ok(Value::Object(object)) => Ok(object),
            _ => Err(format!("{path}: not a JSON object")),
        }
    }

    async fn post(
        &self,
        clock: &dyn Clock,
        ids: &dyn Ids,
        path: &str,
        body: &Value,
    ) -> Result<Map<String, Value>, EngineError> {
        self.call(
            clock,
            ids,
            http::Method::POST,
            path,
            Some(body),
            CALL_TIMEOUT_MS,
        )
        .await
    }

    /// Pins and places, cached once they checked: the pins must be this host's.
    pub(crate) async fn describe(
        &self,
        clock: &dyn Clock,
        ids: &dyn Ids,
    ) -> Result<Described, EngineError> {
        if let Ok(guard) = self.described.lock()
            && let Some(described) = guard.as_ref()
        {
            return Ok(described.clone());
        }
        let answer = self
            .call(clock, ids, http::Method::GET, "/v1/describe", None, 5_000)
            .await?;
        if answer.get("protocol").and_then(count) != Some(1) {
            return Err("describe: unknown engine protocol".into());
        }
        let pins = answer.get("pins").cloned().unwrap_or_default();
        if pins != self.host_pins {
            return Err("describe: the engine's catalog or contract is not this host's".into());
        }
        let places = answer
            .get("places")
            .and_then(Value::as_array)
            .ok_or("describe: no places")?
            .iter()
            .map(|place| place.as_str().filter(|p| is_place(p)).map(str::to_owned))
            .collect::<Option<Vec<String>>>()
            .ok_or("describe: malformed places")?;
        let described = Described { pins, places };
        if let Ok(mut guard) = self.described.lock() {
            *guard = Some(described.clone());
        }
        Ok(described)
    }

    pub(crate) async fn view(
        &self,
        clock: &dyn Clock,
        ids: &dyn Ids,
        conversation: &Value,
    ) -> Result<Value, EngineError> {
        let answer = self
            .post(
                clock,
                ids,
                "/v1/view",
                &json!({ "conversation": conversation }),
            )
            .await?;
        match answer.get("view") {
            Some(view @ Value::Object(_)) => Ok(view.clone()),
            _ => Err("view: no view".into()),
        }
    }

    pub(crate) async fn edit(
        &self,
        clock: &dyn Clock,
        ids: &dyn Ids,
        body: &Value,
    ) -> Result<Answer, EngineError> {
        let answer = self.post(clock, ids, "/v1/edit", body).await?;
        answer_of(answer.get("response"))
    }

    pub(crate) async fn rebase(
        &self,
        clock: &dyn Clock,
        ids: &dyn Ids,
        conversation: &Value,
        save: &Map<String, Value>,
    ) -> Result<Answer, EngineError> {
        let body = json!({ "conversation": conversation, "save": save });
        let answer = self.post(clock, ids, "/v1/rebase", &body).await?;
        answer_of(answer.get("response"))
    }

    /// A saved draft's build input (`Answer::Save` holds the build) or a refusal.
    pub(crate) async fn candidate(
        &self,
        clock: &dyn Clock,
        ids: &dyn Ids,
        conversation: &Value,
        draft_version: u64,
    ) -> Result<Answer, EngineError> {
        let body = json!({ "conversation": conversation, "draftVersion": draft_version });
        let answer = self.post(clock, ids, "/v1/candidate", &body).await?;
        answer_of(answer.get("response"))
    }

    /// Starts a model turn; `Ok(false)` when the engine is busy.
    pub(crate) async fn start_turn(
        &self,
        clock: &dyn Clock,
        ids: &dyn Ids,
        body: &Value,
    ) -> Result<bool, EngineError> {
        match self.post(clock, ids, "/v1/turns", body).await {
            Ok(answer) => Ok(matches!(
                answer.get("state").and_then(Value::as_str),
                Some("started" | "running")
            )),
            Err(error) if error.ends_with(" busy") => Ok(false),
            Err(error) => Err(error),
        }
    }

    /// The turn's events after `after`, waiting up to [`POLL_WAIT_MS`] for something new.
    pub(crate) async fn poll(
        &self,
        clock: &dyn Clock,
        ids: &dyn Ids,
        turn_id: &str,
        after: u64,
    ) -> Result<Polled, EngineError> {
        let path = format!("/v1/turns/{turn_id}/events");
        let body = json!({ "after": after, "waitMs": POLL_WAIT_MS });
        let answer = self
            .call(
                clock,
                ids,
                http::Method::POST,
                &path,
                Some(&body),
                POLL_WAIT_MS + CALL_TIMEOUT_MS,
            )
            .await?;
        let events = answer
            .get("events")
            .and_then(Value::as_array)
            .ok_or("events: none")?
            .iter()
            .map(|event| event.as_object().cloned())
            .collect::<Option<Vec<_>>>()
            .ok_or("events: malformed")?;
        let result = match answer.get("result") {
            None | Some(Value::Null) => None,
            Some(Value::Object(result)) if result.get("kind") == Some(&json!("failed")) => {
                Some(Err(result
                    .get("code")
                    .and_then(Value::as_str)
                    .unwrap_or("unavailable")
                    .to_owned()))
            }
            Some(result) => Some(Ok(answer_of(Some(result))?)),
        };
        Ok(Polled { events, result })
    }

    pub(crate) async fn stop(&self, clock: &dyn Clock, ids: &dyn Ids, turn_id: &str) {
        let path = format!("/v1/turns/{turn_id}/stop");
        let _ignored = self.post(clock, ids, &path, &json!({})).await;
    }
}
