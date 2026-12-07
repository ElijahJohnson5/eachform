//! A tiny control plane for the Console's Studio relay tests (DF-8b): the Studio API's session
//! exchange and the few calls the tests make, on loopback, recording what the relay sent.
//!
//! - `POST sessions` needs the broker token; it answers a session token bound to the tenant and
//!   actor in the exchange, and records the exchange.
//! - With that token: `GET capabilities` (for the bound tenant and actor), `GET features`,
//!   `POST offers/{id}/publication`, `POST drafts`; `GET conversations/{id}` is a 404.
//! - Anything else, or a bad token, is a 401.

use std::collections::HashMap;
use std::net::TcpListener as StdListener;
use std::sync::{Mutex, OnceLock};

use serde_json::{Value, json};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};

pub const BROKER_TOKEN: &str = "efm_broker_console_studio_test";
pub const ENVIRONMENT_ID: &str = "01980000-0000-7000-8000-00000000c0de";
pub const PUBLICATION_ID: &str = "01980000-0000-7000-8000-0000000000aa";

static LISTENER: OnceLock<Mutex<Option<StdListener>>> = OnceLock::new();
/// Every session exchange (its JSON body), in order.
static EXCHANGES: Mutex<Vec<Value>> = Mutex::new(Vec::new());
/// Every call made with a session token: `(method, path)`.
static CALLS: Mutex<Vec<(String, String)>> = Mutex::new(Vec::new());
/// Session token → (tenant, actor).
static SESSIONS: OnceLock<Mutex<HashMap<String, (String, String)>>> = OnceLock::new();

/// Binds the fake on an ephemeral loopback port and returns its URL.
pub fn bind() -> String {
    let listener = StdListener::bind("127.0.0.1:0").unwrap();
    listener.set_nonblocking(true).unwrap();
    let url = format!("http://{}", listener.local_addr().unwrap());
    *LISTENER.get_or_init(|| Mutex::new(None)).lock().unwrap() = Some(listener);
    url
}

/// Starts serving on the bound listener (inside the test's runtime).
pub fn serve() {
    let listener = LISTENER.get().unwrap().lock().unwrap().take().unwrap();
    let listener = TcpListener::from_std(listener).unwrap();
    tokio::spawn(async move {
        while let Ok((stream, _)) = listener.accept().await {
            tokio::spawn(answer(stream));
        }
    });
}

pub fn exchanges() -> Vec<Value> {
    EXCHANGES.lock().unwrap().clone()
}

pub fn calls() -> Vec<(String, String)> {
    CALLS.lock().unwrap().clone()
}

fn sessions() -> &'static Mutex<HashMap<String, (String, String)>> {
    SESSIONS.get_or_init(|| Mutex::new(HashMap::new()))
}

struct Incoming {
    method: String,
    path: String,
    bearer: String,
    body: Vec<u8>,
}

async fn read(stream: &mut TcpStream) -> Option<Incoming> {
    let mut buffer = Vec::new();
    let mut chunk = [0_u8; 4096];
    let head_end = loop {
        let n = stream.read(&mut chunk).await.ok()?;
        if n == 0 {
            return None;
        }
        buffer.extend_from_slice(&chunk[..n]);
        if let Some(at) = buffer.windows(4).position(|w| w == b"\r\n\r\n") {
            break at;
        }
    };
    let head = String::from_utf8(buffer[..head_end].to_vec()).ok()?;
    let mut lines = head.split("\r\n");
    let mut request_line = lines.next()?.split(' ');
    let method = request_line.next()?.to_owned();
    let path = request_line.next()?.to_owned();
    let headers: Vec<(String, String)> = lines
        .filter_map(|line| line.split_once(':'))
        .map(|(k, v)| (k.trim().to_ascii_lowercase(), v.trim().to_owned()))
        .collect();
    let header = |name: &str| headers.iter().find(|(k, _)| k == name).map(|(_, v)| v.clone());
    let length: usize = header("content-length").and_then(|v| v.parse().ok()).unwrap_or(0);
    let mut body = buffer[head_end + 4..].to_vec();
    while body.len() < length {
        let n = stream.read(&mut chunk).await.ok()?;
        if n == 0 {
            return None;
        }
        body.extend_from_slice(&chunk[..n]);
    }
    let bearer = header("authorization")
        .and_then(|value| value.strip_prefix("Bearer ").map(str::to_owned))
        .unwrap_or_default();
    Some(Incoming {
        method,
        path,
        bearer,
        body,
    })
}

async fn answer(mut stream: TcpStream) {
    let Some(request) = read(&mut stream).await else {
        return;
    };
    let path = request
        .path
        .strip_prefix("/api/v1/studio/")
        .unwrap_or_default()
        .to_owned();
    if request.method == "POST" && path == "sessions" {
        if request.bearer != BROKER_TOKEN {
            return write(&mut stream, 401, &json!({ "error": "unauthenticated" })).await;
        }
        let exchange: Value = serde_json::from_slice(&request.body).unwrap_or_default();
        let token = format!("session-{}-{}", exchanges().len() + 1, "s".repeat(40));
        let bound = (
            exchange["tenantExternalId"].as_str().unwrap_or_default().to_owned(),
            exchange["actorId"].as_str().unwrap_or_default().to_owned(),
        );
        sessions().lock().unwrap().insert(token.clone(), bound);
        EXCHANGES.lock().unwrap().push(exchange);
        let session = json!({ "token": token, "expiresAt": "2099-01-01T00:00:00Z" });
        return write(&mut stream, 201, &session).await;
    }
    let Some((tenant, actor)) = sessions().lock().unwrap().get(&request.bearer).cloned() else {
        return write(&mut stream, 401, &json!({ "error": "unauthenticated" })).await;
    };
    CALLS.lock().unwrap().push((request.method.clone(), path.clone()));
    let (status, body) = match (request.method.as_str(), path.as_str()) {
        ("GET", "capabilities") => (
            200,
            json!({
                "appId": "console", "environmentId": ENVIRONMENT_ID, "tenantId": tenant,
                "actorId": actor, "contractDigest": null, "preview": { "data": "synthetic" }
            }),
        ),
        ("GET", "features") => (200, json!({ "features": [] })),
        ("POST", p) if p.starts_with("offers/") && p.ends_with("/publication") => {
            (201, json!({ "id": PUBLICATION_ID, "state": "pending_review" }))
        }
        ("POST", "drafts") => (
            201,
            json!({
                "featureId": "01980000-0000-7000-8000-0000000000f1",
                "draftId": "01980000-0000-7000-8000-0000000000d1",
                "slug": "release-checklist", "revision": 1,
                "sourceDigest": format!("sha256:{}", "a".repeat(64))
            }),
        ),
        _ => (404, json!({ "error": "not_found" })),
    };
    write(&mut stream, status, &body).await;
}

async fn write(stream: &mut TcpStream, status: u16, body: &Value) {
    let bytes = serde_json::to_vec(body).unwrap();
    let head = format!(
        "HTTP/1.1 {status} X\r\ncontent-type: application/json\r\ncontent-length: {}\r\nconnection: close\r\n\r\n",
        bytes.len()
    );
    let _ = stream.write_all(head.as_bytes()).await;
    let _ = stream.write_all(&bytes).await;
    let _ = stream.shutdown().await;
}
