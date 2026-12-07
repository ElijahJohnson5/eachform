//! What the relay answers the browser: JSON with the routes' headers, or an event stream.

use bytes::Bytes;
use http::{HeaderValue, Response, StatusCode, header};
use serde_json::{Map, Value, json};
use tokio::sync::mpsc::UnboundedReceiver;

use crate::body::EachformBody;

pub(crate) type Reply = Response<EachformBody>;

/// A JSON answer (`application/json`, `no-store`, `nosniff`).
pub(crate) fn respond(status: u16, body: &Value) -> Reply {
    let bytes = serde_json::to_vec(body).unwrap_or_default();
    let mut response = Response::new(EachformBody::full(Bytes::from(bytes)));
    *response.status_mut() =
        StatusCode::from_u16(status).unwrap_or(StatusCode::INTERNAL_SERVER_ERROR);
    let headers = response.headers_mut();
    headers.insert(
        header::CONTENT_TYPE,
        HeaderValue::from_static("application/json"),
    );
    headers.insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    headers.insert(
        header::X_CONTENT_TYPE_OPTIONS,
        HeaderValue::from_static("nosniff"),
    );
    response
}

/// `{ code }` with `status`.
pub(crate) fn code(status: u16, code: &str) -> Reply {
    respond(status, &json!({ "code": code }))
}

pub(crate) fn unavailable() -> Reply {
    code(503, "studio_unavailable")
}

pub(crate) fn bad_request() -> Reply {
    code(400, "bad_request")
}

pub(crate) fn not_found() -> Reply {
    code(404, "not_found")
}

/// A JSON object answer.
pub(crate) fn object(status: u16, body: Map<String, Value>) -> Reply {
    respond(status, &Value::Object(body))
}

/// A turn's events as Server-Sent Events.
pub(crate) fn event_stream(receiver: UnboundedReceiver<Bytes>) -> Reply {
    let mut response = Response::new(EachformBody::stream(receiver));
    let headers = response.headers_mut();
    headers.insert(
        header::CONTENT_TYPE,
        HeaderValue::from_static("text/event-stream; charset=utf-8"),
    );
    headers.insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    headers.insert(
        header::X_CONTENT_TYPE_OPTIONS,
        HeaderValue::from_static("nosniff"),
    );
    headers.insert("x-accel-buffering", HeaderValue::from_static("no"));
    response
}

/// A refused or failed step: the status and body the browser gets (or a turn's `error` event).
#[derive(Debug, Clone)]
pub(crate) struct Failure {
    pub(crate) status: u16,
    pub(crate) body: Map<String, Value>,
}

impl Failure {
    pub(crate) fn new(status: u16, body: Map<String, Value>) -> Self {
        Self { status, body }
    }

    pub(crate) fn code(status: u16, code: &str) -> Self {
        let mut body = Map::new();
        body.insert("code".to_owned(), Value::String(code.to_owned()));
        Self { status, body }
    }

    pub(crate) fn unavailable() -> Self {
        Self::code(503, "studio_unavailable")
    }

    pub(crate) fn code_is(&self, code: &str) -> bool {
        self.body.get("code").and_then(Value::as_str) == Some(code)
    }

    pub(crate) fn reply(&self) -> Reply {
        object(self.status, self.body.clone())
    }
}
