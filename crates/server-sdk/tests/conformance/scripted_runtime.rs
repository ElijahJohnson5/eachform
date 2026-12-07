//! A runtime on 127.0.0.1 that answers from a case's script (as `scripted-runtime.ts`): one
//! request per connection, HTTP/1.1, with the runtime's response MAC or a broken one.

use std::sync::{Arc, Mutex};
use std::time::{SystemTime, UNIX_EPOCH};

use eachform_server::protocol::signing::{
    HEADER_KEY_ID, HEADER_NONCE, HEADER_RESPONSE_SIGNATURE, HEADER_SIGNATURE, HEADER_TIMESTAMP,
    ResponseKey, ResponseSigningInput, body_sha256_hex, is_timestamp_fresh, sign, sign_response,
    signing_string,
};
use serde_json::Value;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};
use tokio::task::JoinSet;

use crate::support::{fixtures_dir, read_bytes};

/// A request as the runtime received it.
#[derive(Debug, Clone)]
pub(crate) struct Received {
    pub(crate) method: String,
    pub(crate) path: String,
    /// Lower-case names; repeated headers joined with `, ` (as Node does).
    pub(crate) headers: Vec<(String, String)>,
    pub(crate) body: Vec<u8>,
    pub(crate) verified: bool,
}

impl Received {
    pub(crate) fn header(&self, name: &str) -> Option<String> {
        let values: Vec<&str> = self
            .headers
            .iter()
            .filter(|(key, _)| key == name)
            .map(|(_, value)| value.as_str())
            .collect();
        (!values.is_empty()).then(|| values.join(", "))
    }
}

#[derive(Debug, Default)]
struct State {
    requests: Vec<Received>,
    used: Vec<usize>,
    unexpected: usize,
}

pub(crate) struct ScriptedRuntime {
    pub(crate) url: String,
    state: Arc<Mutex<State>>,
    tasks: JoinSet<()>,
}

impl ScriptedRuntime {
    pub(crate) fn requests(&self) -> Vec<Received> {
        self.state
            .lock()
            .map(|state| state.requests.clone())
            .unwrap_or_default()
    }

    pub(crate) fn unexpected(&self) -> usize {
        self.state
            .lock()
            .map(|state| state.unexpected)
            .unwrap_or_default()
    }

    pub(crate) fn close(mut self) {
        self.tasks.abort_all();
    }
}

struct Script {
    key_id: String,
    secret: Vec<u8>,
    answers: Vec<Value>,
}

/// JSON with each `"<traceId>"` replaced by the request's trace id.
fn with_trace_id(value: &Value, trace_id: &str) -> Value {
    match value {
        Value::String(text) if text == "<traceId>" => Value::String(trace_id.to_owned()),
        Value::Array(items) => Value::Array(
            items
                .iter()
                .map(|item| with_trace_id(item, trace_id))
                .collect(),
        ),
        Value::Object(members) => Value::Object(
            members
                .iter()
                .map(|(key, item)| (key.clone(), with_trace_id(item, trace_id)))
                .collect(),
        ),
        _ => value.clone(),
    }
}

fn trace_id_of(body: &[u8]) -> String {
    serde_json::from_slice::<Value>(body)
        .ok()
        .and_then(|body| body["context"]["traceId"].as_str().map(str::to_owned))
        .unwrap_or_default()
}

/// The fixture's bytes, or its JSON with `patch` applied and re-serialized.
fn fixture_bytes(path: &str, patch: Option<&Value>) -> Vec<u8> {
    let bytes = read_bytes(&fixtures_dir().join(path));
    let Some(patch) = patch
        .and_then(Value::as_array)
        .filter(|patch| !patch.is_empty())
    else {
        return bytes;
    };
    let mut document: Value =
        serde_json::from_slice(&bytes).unwrap_or_else(|error| panic!("{path}: {error}"));
    for step in patch {
        let pointer = step["pointer"].as_str().unwrap_or_default();
        let target = document
            .pointer_mut(pointer)
            .unwrap_or_else(|| panic!("cannot patch {pointer}"));
        *target = step["value"].clone();
    }
    serde_json::to_vec(&document).unwrap_or_default()
}

pub(crate) fn unix_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |since| {
            u64::try_from(since.as_millis()).unwrap_or(u64::MAX)
        })
}

fn verifies(script: &Script, request: &Received) -> bool {
    let header = |name: &str| request.header(name).unwrap_or_default();
    let timestamp = header(HEADER_TIMESTAMP);
    let fresh = timestamp
        .parse::<u64>()
        .is_ok_and(|ms| is_timestamp_fresh(ms, unix_ms()));
    let Ok(string) = signing_string(
        &request.method,
        &request.path,
        &timestamp,
        &header(HEADER_NONCE),
        &body_sha256_hex(&request.body),
    ) else {
        return false;
    };
    fresh
        && header(HEADER_KEY_ID) == script.key_id
        && sign(&script.secret, &string).is_ok_and(|expected| expected == header(HEADER_SIGNATURE))
}

pub(crate) fn mac_headers(
    request: &Received,
    key_id: &str,
    secret: &[u8],
    status: u16,
    body: &[u8],
) -> Vec<(String, String)> {
    let header = |name: &str| request.header(name).unwrap_or_default();
    let (timestamp, nonce) = (header(HEADER_TIMESTAMP), header(HEADER_NONCE));
    let (request_sha, response_sha) = (body_sha256_hex(&request.body), body_sha256_hex(body));
    let input = ResponseSigningInput {
        key_id,
        status,
        method: &request.method,
        path: &request.path,
        timestamp: &timestamp,
        nonce: &nonce,
        request_body_sha256: &request_sha,
        response_body_sha256: &response_sha,
    };
    let (Ok(string), Ok(key)) = (input.signing_string(), ResponseKey::derive(secret)) else {
        return Vec::new();
    };
    vec![
        (HEADER_KEY_ID.to_owned(), key_id.to_owned()),
        (
            HEADER_RESPONSE_SIGNATURE.to_owned(),
            sign_response(&key, &string),
        ),
    ]
}

/// Reads one request: head, then a `content-length` body.
pub(crate) async fn read_request(stream: &mut TcpStream) -> Option<Received> {
    let mut buffer = Vec::new();
    let mut chunk = [0_u8; 4096];
    let head_end = loop {
        if let Some(at) = buffer.windows(4).position(|window| window == b"\r\n\r\n") {
            break at;
        }
        let read = stream.read(&mut chunk).await.ok()?;
        if read == 0 {
            return None;
        }
        buffer.extend_from_slice(&chunk[..read]);
    };
    let head = String::from_utf8(buffer[..head_end].to_vec()).ok()?;
    let mut lines = head.split("\r\n");
    let mut start = lines.next()?.split(' ');
    let (method, path) = (start.next()?.to_owned(), start.next()?.to_owned());
    let headers: Vec<(String, String)> = lines
        .filter_map(|line| line.split_once(':'))
        .map(|(name, value)| (name.trim().to_ascii_lowercase(), value.trim().to_owned()))
        .collect();
    let length: usize = headers
        .iter()
        .find(|(name, _)| name == "content-length")
        .and_then(|(_, value)| value.parse().ok())
        .unwrap_or(0);
    let mut body = buffer[head_end + 4..].to_vec();
    while body.len() < length {
        let read = stream.read(&mut chunk).await.ok()?;
        if read == 0 {
            return None;
        }
        body.extend_from_slice(&chunk[..read]);
    }
    Some(Received {
        method,
        path,
        headers,
        body,
        verified: false,
    })
}

async fn serve(mut stream: TcpStream, script: Arc<Script>, state: Arc<Mutex<State>>) {
    let Some(mut request) = read_request(&mut stream).await else {
        return;
    };
    request.verified = verifies(&script, &request);
    let answer = {
        let Ok(mut state) = state.lock() else {
            return;
        };
        state.requests.push(request.clone());
        // The first unused answer for this request: in script order, by path when it names one.
        let index = script
            .answers
            .iter()
            .enumerate()
            .position(|(at, candidate)| {
                !state.used.contains(&at)
                    && candidate
                        .get("path")
                        .and_then(Value::as_str)
                        .is_none_or(|path| path == request.path)
            });
        if let Some(index) = index {
            state.used.push(index);
        } else {
            state.unexpected += 1;
        }
        index.and_then(|index| script.answers.get(index).cloned())
    };
    let Some(answer) = answer else {
        let _ = stream.write_all(b"HTTP/1.1 500 Internal Server Error\r\ncontent-length: 0\r\nconnection: close\r\n\r\n").await;
        return;
    };
    match answer.get("behavior").and_then(Value::as_str) {
        Some("never") => {
            // Hold the connection open until the runner closes the runtime.
            std::future::pending::<()>().await;
        }
        Some("close") => return,
        _ => {}
    }
    let status = answer
        .get("status")
        .and_then(Value::as_u64)
        .and_then(|s| u16::try_from(s).ok())
        .unwrap_or(200);
    let body: Vec<u8> = if let Some(fixture) = answer.get("fixture").and_then(Value::as_str) {
        fixture_bytes(fixture, answer.get("patch"))
    } else if let Some(text) = answer.get("text").and_then(Value::as_str) {
        text.as_bytes().to_vec()
    } else if let Some(json) = answer.get("json") {
        serde_json::to_vec(&with_trace_id(json, &trace_id_of(&request.body))).unwrap_or_default()
    } else {
        Vec::new()
    };
    let pad_to = answer
        .get("padTo")
        .and_then(Value::as_u64)
        .and_then(|n| usize::try_from(n).ok())
        .unwrap_or(0);
    let mut body = body;
    if body.len() < pad_to {
        body.resize(pad_to, b' ');
    }
    let mac = match answer.get("mac").and_then(Value::as_str).unwrap_or("valid") {
        "valid" if request.verified => {
            mac_headers(&request, &script.key_id, &script.secret, status, &body)
        }
        "other-secret" => mac_headers(&request, &script.key_id, &[0xa5; 32], status, &body),
        "other-key-id" => {
            let mut headers = mac_headers(&request, &script.key_id, &script.secret, status, &body);
            for (name, value) in &mut headers {
                if name == HEADER_KEY_ID {
                    "other-key".clone_into(value);
                }
            }
            headers
        }
        _ => Vec::new(),
    };
    let mut head = format!(
        "HTTP/1.1 {status} X\r\ncontent-type: application/json\r\ncontent-length: {}\r\nconnection: close\r\n",
        body.len()
    );
    for (name, value) in mac {
        head.push_str(&format!("{name}: {value}\r\n"));
    }
    // Extra headers (e.g. `x-eachform-guard-attestation`), sent as they are.
    for (name, value) in answer["headers"].as_object().into_iter().flatten() {
        head.push_str(&format!(
            "{name}: {}\r\n",
            value.as_str().unwrap_or_default()
        ));
    }
    head.push_str("\r\n");
    let _ = stream.write_all(head.as_bytes()).await;
    let _ = stream.write_all(&body).await;
    let _ = stream.shutdown().await;
}

pub(crate) async fn start(key_id: &str, secret: Vec<u8>, answers: Vec<Value>) -> ScriptedRuntime {
    let listener = TcpListener::bind("127.0.0.1:0")
        .await
        .unwrap_or_else(|error| panic!("bind: {error}"));
    let port = listener
        .local_addr()
        .map(|address| address.port())
        .unwrap_or_default();
    let script = Arc::new(Script {
        key_id: key_id.to_owned(),
        secret,
        answers,
    });
    let state = Arc::new(Mutex::new(State::default()));
    let mut tasks = JoinSet::new();
    let accept_state = Arc::clone(&state);
    tasks.spawn(async move {
        let mut connections = JoinSet::new();
        while let Ok((stream, _)) = listener.accept().await {
            connections.spawn(serve(
                stream,
                Arc::clone(&script),
                Arc::clone(&accept_state),
            ));
        }
    });
    ScriptedRuntime {
        url: format!("http://127.0.0.1:{port}"),
        state,
        tasks,
    }
}
