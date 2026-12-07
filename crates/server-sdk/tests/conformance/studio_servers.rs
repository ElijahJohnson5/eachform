//! The Studio cases' scripted control plane and scripted engine process (as `studio.ts`), on
//! 127.0.0.1, one request per connection. The control plane answers from the case's script and
//! records every request; the engine speaks the `eachform authoring serve` API (signed requests,
//! MACed answers) from the case's engine script and records every call as `{op, input}`.

use std::sync::{Arc, Mutex};

use eachform_server::protocol::signing::{
    HEADER_KEY_ID, HEADER_NONCE, HEADER_SIGNATURE, HEADER_TIMESTAMP, body_sha256_hex,
    is_timestamp_fresh, sign, signing_string,
};
use serde_json::{Map, Value, json};
use tokio::io::AsyncWriteExt;
use tokio::net::{TcpListener, TcpStream};
use tokio::task::JoinSet;

use crate::scripted_runtime::{Received, mac_headers, read_request, unix_ms};

pub(crate) const BROKER_TOKEN: &str = "broker-token-1";
pub(crate) const ENGINE_KEY_ID: &str = "studio-engine-1";
pub(crate) const ENGINE_SECRET: &str =
    "7f3c1d2e4b5a69788796a5b4c3d2e1f00f1e2d3c4b5a69788796a5b4c3d2e1f0";

async fn respond(stream: &mut TcpStream, status: u16, headers: &[(String, String)], body: &[u8]) {
    let mut head = format!(
        "HTTP/1.1 {status} X\r\ncontent-type: application/json\r\ncontent-length: {}\r\nconnection: close\r\n",
        body.len()
    );
    for (name, value) in headers {
        head.push_str(&format!("{name}: {value}\r\n"));
    }
    head.push_str("\r\n");
    let _ = stream.write_all(head.as_bytes()).await;
    let _ = stream.write_all(body).await;
    let _ = stream.shutdown().await;
}

fn body_json(request: &Received) -> Option<Value> {
    (!request.body.is_empty()).then(|| serde_json::from_slice(&request.body).unwrap_or(Value::Null))
}

#[derive(Default)]
pub(crate) struct PlaneState {
    requests: Vec<Value>,
    used: Vec<usize>,
    tokens: Vec<String>,
    unexpected: usize,
}

/// A running scripted server.
pub(crate) struct Scripted<S> {
    pub(crate) url: String,
    state: Arc<Mutex<S>>,
    tasks: JoinSet<()>,
}

impl<S> Scripted<S> {
    pub(crate) fn close(mut self) {
        self.tasks.abort_all();
    }
}

impl Scripted<PlaneState> {
    pub(crate) fn requests(&self) -> Vec<Value> {
        self.state
            .lock()
            .map(|s| s.requests.clone())
            .unwrap_or_default()
    }
    pub(crate) fn unexpected(&self) -> usize {
        self.state.lock().map(|s| s.unexpected).unwrap_or(1)
    }
}

impl Scripted<EngineState> {
    pub(crate) fn calls(&self) -> Vec<Value> {
        self.state
            .lock()
            .map(|s| s.calls.clone())
            .unwrap_or_default()
    }
    pub(crate) fn problems(&self) -> Vec<String> {
        self.state
            .lock()
            .map(|s| s.problems.clone())
            .unwrap_or_default()
    }
}

async fn plane_answer(request: &Received, test: &Value, state: &Mutex<PlaneState>) -> (u16, Value) {
    let path = request
        .path
        .strip_prefix("/api/v1/studio/")
        .unwrap_or(&request.path)
        .to_owned();
    let token = request
        .header("authorization")
        .unwrap_or_default()
        .trim_start_matches("Bearer ")
        .to_owned();
    let Ok(mut state) = state.lock() else {
        return (500, json!({}));
    };
    let auth = if token == BROKER_TOKEN {
        "broker"
    } else if state.tokens.contains(&token) {
        "session"
    } else {
        "other"
    };
    let mut recorded = json!({ "method": request.method, "path": path, "auth": auth });
    if let Some(body) = body_json(request) {
        recorded["json"] = body;
    }
    state.requests.push(recorded);
    if request.method == "POST" && path == "sessions" {
        if let Some(status) = test["sessions"]["status"].as_u64() {
            return (
                u16::try_from(status).unwrap_or(500),
                json!({ "code": "refused" }),
            );
        }
        let issued = format!("session-token-{}", state.tokens.len() + 1);
        state.tokens.push(issued.clone());
        return (201, json!({ "token": issued, "expiresIn": 60 }));
    }
    let script = test["controlPlane"].as_array().cloned().unwrap_or_default();
    let found = script.iter().enumerate().find(|(at, answer)| {
        !state.used.contains(at)
            && answer["method"].as_str() == Some(request.method.as_str())
            && answer["path"].as_str() == Some(path.as_str())
    });
    let Some((at, answer)) = found else {
        state.unexpected += 1;
        return (500, json!({ "code": "unscripted" }));
    };
    state.used.push(at);
    let status = answer["status"].as_u64().unwrap_or(200);
    (
        u16::try_from(status).unwrap_or(500),
        answer.get("json").cloned().unwrap_or(Value::Null),
    )
}

/// The scripted control plane for `test`.
pub(crate) async fn start_control_plane(test: &Value) -> Scripted<PlaneState> {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("http://{}", listener.local_addr().unwrap());
    let state = Arc::new(Mutex::new(PlaneState::default()));
    let mut tasks = JoinSet::new();
    let (test, shared) = (Arc::new(test.clone()), Arc::clone(&state));
    tasks.spawn(async move {
        loop {
            let Ok((mut stream, _)) = listener.accept().await else {
                return;
            };
            let (test, state) = (Arc::clone(&test), Arc::clone(&shared));
            tokio::spawn(async move {
                let Some(request) = read_request(&mut stream).await else {
                    return;
                };
                let (status, body) = plane_answer(&request, &test, &state).await;
                let bytes = if body.is_null() {
                    Vec::new()
                } else {
                    serde_json::to_vec(&body).unwrap()
                };
                respond(&mut stream, status, &[], &bytes).await;
            });
        }
    });
    Scripted { url, state, tasks }
}

#[derive(Default)]
pub(crate) struct EngineState {
    calls: Vec<Value>,
    problems: Vec<String>,
}

fn verified(request: &Received, secret: &[u8]) -> bool {
    let header = |name: &str| request.header(name).unwrap_or_default();
    let timestamp = header(HEADER_TIMESTAMP);
    let Ok(string) = signing_string(
        &request.method,
        &request.path,
        &timestamp,
        &header(HEADER_NONCE),
        &body_sha256_hex(&request.body),
    ) else {
        return false;
    };
    timestamp
        .parse::<u64>()
        .is_ok_and(|ms| is_timestamp_fresh(ms, unix_ms()))
        && header(HEADER_KEY_ID) == ENGINE_KEY_ID
        && sign(secret, &string).is_ok_and(|expected| expected == header(HEADER_SIGNATURE))
}

fn engine_answer(
    request: &Received,
    script: &Value,
    pins: &Value,
    state: &Mutex<EngineState>,
) -> (u16, Value) {
    let body = body_json(request).unwrap_or(Value::Null);
    let record = |op: &str, input: Value| {
        if let Ok(mut state) = state.lock() {
            state.calls.push(json!({ "op": op, "input": input }));
        }
    };
    let path = request.path.as_str();
    match (request.method.as_str(), path) {
        ("GET", "/v1/describe") => (
            200,
            json!({ "protocol": 1, "pins": pins, "places": script["places"] }),
        ),
        ("POST", "/v1/view") => {
            record("view", json!({ "conversation": body["conversation"] }));
            (200, json!({ "view": script["view"] }))
        }
        ("POST", "/v1/edit") => {
            record("edit", body);
            (200, json!({ "response": script["edit"] }))
        }
        ("POST", "/v1/rebase") => {
            record("rebase", body);
            (200, json!({ "response": script["rebase"] }))
        }
        ("POST", "/v1/candidate") => {
            record("candidate", body);
            (200, json!({ "response": script["candidate"] }))
        }
        ("POST", "/v1/turns") => {
            let mut input: Map<String, Value> = body.as_object().cloned().unwrap_or_default();
            input.remove("turnId");
            record("respond", Value::Object(input));
            (200, json!({ "turnId": body["turnId"], "state": "started" }))
        }
        ("POST", turn) if turn.ends_with("/events") => {
            let events: Vec<Value> = script["turn"]["events"]
                .as_array()
                .into_iter()
                .flatten()
                .enumerate()
                .map(|(at, event)| {
                    let mut event = event.clone();
                    event["id"] = json!(at + 1);
                    event
                })
                .filter(|event| event["id"].as_u64() > body["after"].as_u64())
                .collect();
            (
                200,
                json!({ "events": events, "done": true, "result": script["turn"]["response"] }),
            )
        }
        ("POST", turn) if turn.ends_with("/stop") => (200, json!({ "stopped": true })),
        _ => (404, json!({ "error": "not_found" })),
    }
}

/// The scripted engine process for `script`, pinned to the host's `pins`.
pub(crate) async fn start_engine(script: &Value, pins: Value) -> Scripted<EngineState> {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("http://{}", listener.local_addr().unwrap());
    let state = Arc::new(Mutex::new(EngineState::default()));
    let secret: Vec<u8> = (0..ENGINE_SECRET.len())
        .step_by(2)
        .map(|at| u8::from_str_radix(&ENGINE_SECRET[at..at + 2], 16).unwrap())
        .collect();
    let mut tasks = JoinSet::new();
    let (script, shared) = (Arc::new(script.clone()), Arc::clone(&state));
    let (pins, secret) = (Arc::new(pins), Arc::new(secret));
    tasks.spawn(async move {
        loop {
            let Ok((mut stream, _)) = listener.accept().await else {
                return;
            };
            let (script, state) = (Arc::clone(&script), Arc::clone(&shared));
            let (pins, secret) = (Arc::clone(&pins), Arc::clone(&secret));
            tokio::spawn(async move {
                let Some(request) = read_request(&mut stream).await else {
                    return;
                };
                if !verified(&request, &secret) {
                    if let Ok(mut state) = state.lock() {
                        state
                            .problems
                            .push(format!("unsigned engine request {}", request.path));
                    }
                    return respond(&mut stream, 401, &[], br#"{"error":"unauthenticated"}"#).await;
                }
                let (status, body) = engine_answer(&request, &script, &pins, &state);
                let bytes = serde_json::to_vec(&body).unwrap();
                let headers = mac_headers(&request, ENGINE_KEY_ID, &secret, status, &bytes);
                respond(&mut stream, status, &headers, &bytes).await;
            });
        }
    });
    Scripted { url, state, tasks }
}
