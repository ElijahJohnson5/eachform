//! A tiny real runtime for the Console's host route tests: an HTTP/1.1 server on
//! loopback that refuses any request whose `x-eachform-*` signature does not verify, and MACs its
//! answers with the response key, as `eachform-runtime` does. What it answers depends on the slot
//! context's `feature` hint, so one server covers every case:
//!
//! - `bad-mac`: a resolution MACed with another key;
//! - `server-error`: a signed 500;
//! - `hang`: no answer for 3 s;
//! - `wrong-trace`: a resolution for another trace id;
//! - `reads-<resource>` (`reads-apps-list` for `apps.list`): a panel that reads that resource, with the input it
//!   takes built from the slot context (`app`, and `environment` = `development`);
//! - anything else: one static panel.
//!
//! Pages, navigation, the main menu and the overview region answer as `fake_pages.rs` scripts;
//! guard evaluations and the installation index as `fake_guards.rs` scripts.

use std::net::TcpListener as StdListener;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Mutex, OnceLock};
use std::time::Duration;

use eachform_protocol::attestation::ATTESTATION_HEADER;
use eachform_protocol::signing::{
    self, HEADER_KEY_ID, HEADER_NONCE, HEADER_SIGNATURE, HEADER_TIMESTAMP, ResponseKey, ResponseSigningInput,
};
use serde_json::{Value, json};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};

pub const KEY_ID: &str = "console-test";
pub const SECRET: [u8; 32] = [0x5a; 32];

/// The listener the test app's config points at, bound before the app is built.
static LISTENER: OnceLock<Mutex<Option<StdListener>>> = OnceLock::new();
/// The bound listener's URL.
static URL: OnceLock<String> = OnceLock::new();
/// Every slot-request the fake accepted (verified), in order.
static RECEIVED: Mutex<Vec<Value>> = Mutex::new(Vec::new());
/// Every connection made to the fake, verified or not.
static CONNECTIONS: AtomicUsize = AtomicUsize::new(0);

pub fn secret_hex() -> String {
    SECRET.iter().map(|b| format!("{b:02x}")).collect()
}

/// Binds the fake on an ephemeral loopback port and returns its URL. Call once per process.
pub fn bind() -> String {
    let listener = StdListener::bind("127.0.0.1:0").unwrap();
    listener.set_nonblocking(true).unwrap();
    let url = format!("http://{}", listener.local_addr().unwrap());
    *LISTENER.get_or_init(|| Mutex::new(None)).lock().unwrap() = Some(listener);
    let _ = URL.set(url.clone());
    url
}

/// The URL [`bind`] returned.
pub fn url() -> String {
    URL.get().unwrap().clone()
}

/// Starts serving on the bound listener (inside the test's runtime).
pub fn serve() {
    let listener = LISTENER.get().unwrap().lock().unwrap().take().unwrap();
    let listener = TcpListener::from_std(listener).unwrap();
    tokio::spawn(async move {
        while let Ok((stream, _)) = listener.accept().await {
            CONNECTIONS.fetch_add(1, Ordering::SeqCst);
            tokio::spawn(answer(stream));
        }
    });
}

pub fn received() -> Vec<Value> {
    RECEIVED.lock().unwrap().clone()
}

/// How many connections reached the fake at all.
pub fn connections() -> usize {
    CONNECTIONS.load(Ordering::SeqCst)
}

struct Incoming {
    method: String,
    path: String,
    headers: Vec<(String, String)>,
    body: Vec<u8>,
}

impl Incoming {
    fn header(&self, name: &str) -> Option<&str> {
        self.headers
            .iter()
            .find(|(key, _)| key == name)
            .map(|(_, value)| value.as_str())
    }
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
    let length: usize = headers
        .iter()
        .find(|(k, _)| k == "content-length")
        .and_then(|(_, v)| v.parse().ok())
        .unwrap_or(0);
    let mut body = buffer[head_end + 4..].to_vec();
    while body.len() < length {
        let n = stream.read(&mut chunk).await.ok()?;
        if n == 0 {
            return None;
        }
        body.extend_from_slice(&chunk[..n]);
    }
    Some(Incoming {
        method,
        path,
        headers,
        body,
    })
}

/// Whether the request carries a valid signature by [`KEY_ID`], as the runtime checks it.
fn verified(request: &Incoming) -> bool {
    let (Some(key_id), Some(timestamp), Some(nonce), Some(signature)) = (
        request.header(HEADER_KEY_ID),
        request.header(HEADER_TIMESTAMP),
        request.header(HEADER_NONCE),
        request.header(HEADER_SIGNATURE),
    ) else {
        return false;
    };
    let now_ms = u64::try_from(
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_millis(),
    )
    .unwrap();
    let fresh = signing::parse_timestamp(timestamp).is_ok_and(|ms| signing::is_timestamp_fresh(ms, now_ms));
    let to_sign = signing::signing_string(
        &request.method,
        &request.path,
        timestamp,
        nonce,
        &signing::body_sha256_hex(&request.body),
    );
    key_id == KEY_ID && fresh && to_sign.is_ok_and(|s| signing::verify(&SECRET, &s, signature))
}

async fn answer(mut stream: TcpStream) {
    let Some(request) = read(&mut stream).await else {
        return;
    };
    let known = [
        "/v1/resolve-slot",
        "/v1/resolve-page",
        "/v1/resolve-navigation",
        "/v1/evaluate-guard",
        "/v1/installation-index",
    ];
    if !known.contains(&request.path.as_str()) || !verified(&request) {
        // Like the runtime: an unauthenticated request gets an unsigned 401.
        write(&mut stream, 401, &[], None, None).await;
        return;
    }
    if let Some(reply) = super::fake_guards::answer(&request.path, &request.body).await {
        let attestation = reply.attestation.as_deref();
        respond_attested(&mut stream, &request, reply.status, &reply.body, attestation).await;
        return;
    }
    let slot_request: Value = serde_json::from_slice(&request.body).unwrap();
    RECEIVED.lock().unwrap().push(slot_request.clone());
    if let Some((status, body)) = super::fake_pages::answer(&request.path, &slot_request) {
        respond(&mut stream, &request, status, &body, SECRET).await;
        return;
    }
    let trace = slot_request["context"]["traceId"]
        .as_str()
        .unwrap_or_default()
        .to_owned();
    let hint = slot_request["slotContext"]["feature"]
        .as_str()
        .unwrap_or_default()
        .to_owned();

    let (status, body, key) = match hint.as_str() {
        "server-error" => (500, json!({ "error": "internal" }), SECRET),
        "bad-mac" => (200, resolution(&trace, &static_panel()), [0x11; 32]),
        "wrong-trace" => (200, resolution(&"f".repeat(32), &static_panel()), SECRET),
        hint if hint.starts_with("reads-") => {
            let resource = hint["reads-".len()..].replacen('-', ".", 1);
            let panel = data_panel(&resource, &slot_request["slotContext"]);
            (200, resolution(&trace, &panel), SECRET)
        }
        "hang" => {
            tokio::time::sleep(Duration::from_secs(3)).await;
            (200, resolution(&trace, &static_panel()), SECRET)
        }
        _ => (200, resolution(&trace, &static_panel()), SECRET),
    };
    respond(&mut stream, &request, status, &body, key).await;
}

/// A signed answer, MACed with the response key derived from `key`.
async fn respond(stream: &mut TcpStream, request: &Incoming, status: u16, body: &Value, key: [u8; 32]) {
    signed(stream, request, status, body, key, None).await;
}

/// [`respond`] with the fake's key and a guard attestation header.
async fn respond_attested(
    stream: &mut TcpStream,
    request: &Incoming,
    status: u16,
    body: &Value,
    attestation: Option<&str>,
) {
    signed(stream, request, status, body, SECRET, attestation).await;
}

async fn signed(
    stream: &mut TcpStream,
    request: &Incoming,
    status: u16,
    body: &Value,
    key: [u8; 32],
    attestation: Option<&str>,
) {
    let bytes = serde_json::to_vec(body).unwrap();
    let response_key = ResponseKey::derive(&key).unwrap();
    let input = ResponseSigningInput {
        key_id: KEY_ID,
        status,
        method: &request.method,
        path: &request.path,
        timestamp: request.header(HEADER_TIMESTAMP).unwrap_or_default(),
        nonce: request.header(HEADER_NONCE).unwrap_or_default(),
        request_body_sha256: &signing::body_sha256_hex(&request.body),
        response_body_sha256: &signing::body_sha256_hex(&bytes),
    };
    let mac = signing::sign_response(&response_key, &input.signing_string().unwrap());
    write(stream, status, &bytes, Some(&mac), attestation).await;
}

async fn write(stream: &mut TcpStream, status: u16, body: &[u8], mac: Option<&str>, attestation: Option<&str>) {
    let mut head = format!(
        "HTTP/1.1 {status} X\r\ncontent-type: application/json\r\ncontent-length: {}\r\nconnection: close\r\n",
        body.len()
    );
    if let Some(mac) = mac {
        // Like the runtime: the MAC and the key id it was made with.
        head.push_str(&format!(
            "x-eachform-response-signature: {mac}\r\n{HEADER_KEY_ID}: {KEY_ID}\r\n"
        ));
    }
    if let Some(token) = attestation {
        head.push_str(&format!("{ATTESTATION_HEADER}: {token}\r\n"));
    }
    head.push_str("\r\n");
    let _ = stream.write_all(head.as_bytes()).await;
    let _ = stream.write_all(body).await;
    let _ = stream.shutdown().await;
}

fn resolution(trace: &str, panel: &Value) -> Value {
    json!({ "generation": 3, "traceId": trace, "panels": [panel] })
}

pub fn static_panel() -> Value {
    json!({
        "feature": "console-release-checklist",
        "panelId": "sidebar",
        "tree": { "protocol": 1, "data": {}, "root": { "type": "text", "value": "Release checklist", "tone": "strong" } },
        "data": {}
    })
}

/// A panel that reads `resource` (its tree only names the data key).
fn data_panel(resource: &str, slot_context: &Value) -> Value {
    let input = match resource {
        "apps.list" | "members.list" => json!({}),
        "installations.list" => json!({ "app": slot_context["app"], "environment": "development" }),
        _ => json!({ "app": slot_context["app"] }),
    };
    json!({
        "feature": "console-insights",
        "panelId": "sidebar",
        "tree": {
            "protocol": 1,
            "data": { "rows": { "resource": resource, "input": {} } },
            "root": { "type": "text", "value": "Insights" }
        },
        "data": { "rows": { "resource": resource, "input": input } }
    })
}
