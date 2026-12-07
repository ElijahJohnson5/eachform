//! A tiny authoring engine for the Console's Studio tests (DF-8d): `eachform authoring serve`'s
//! protocol on loopback, refusing any request whose signature does not verify under the Console's
//! engine key and MACing its answers, as the engine process does. It answers what reading and
//! checking a saved draft need:
//!
//! - `POST /v1/view`: a view naming the conversation and its saved draft's version;
//! - `POST /v1/candidate`: the build input of the draft version asked for.
//!
//! Anything else is a signed 404. Every verified call is recorded as `(op, draft version)`.

use std::net::TcpListener as StdListener;
use std::sync::{Mutex, OnceLock};

use eachform_protocol::signing::{
    self, HEADER_KEY_ID, HEADER_NONCE, HEADER_SIGNATURE, HEADER_TIMESTAMP, ResponseKey, ResponseSigningInput,
};
use serde_json::{Value, json};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};

pub const KEY_ID: &str = "console-studio";
pub const SECRET: [u8; 32] = [0x7e; 32];

static LISTENER: OnceLock<Mutex<Option<StdListener>>> = OnceLock::new();
static CALLS: Mutex<Vec<(String, Value)>> = Mutex::new(Vec::new());

pub fn secret_hex() -> String {
    SECRET.iter().map(|b| format!("{b:02x}")).collect()
}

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

/// Every verified call: `("view" | "candidate", the draft version it was about)`.
pub fn calls() -> Vec<(String, Value)> {
    CALLS.lock().unwrap().clone()
}

struct Incoming {
    method: String,
    path: String,
    headers: Vec<(String, String)>,
    body: Vec<u8>,
}

impl Incoming {
    fn header(&self, name: &str) -> &str {
        self.headers
            .iter()
            .find(|(key, _)| key == name)
            .map_or("", |(_, value)| value.as_str())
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

fn verified(request: &Incoming) -> bool {
    let to_sign = signing::signing_string(
        &request.method,
        &request.path,
        request.header(HEADER_TIMESTAMP),
        request.header(HEADER_NONCE),
        &signing::body_sha256_hex(&request.body),
    );
    request.header(HEADER_KEY_ID) == KEY_ID
        && to_sign.is_ok_and(|s| signing::verify(&SECRET, &s, request.header(HEADER_SIGNATURE)))
}

fn digest(c: char) -> String {
    format!("sha256:{}", c.to_string().repeat(64))
}

async fn answer(mut stream: TcpStream) {
    let Some(request) = read(&mut stream).await else {
        return;
    };
    if !verified(&request) {
        return write(&mut stream, 401, b"{}", None).await;
    }
    let body: Value = serde_json::from_slice(&request.body).unwrap_or_default();
    let conversation = &body["conversation"];
    let (status, answer) = match (request.method.as_str(), request.path.as_str()) {
        ("POST", "/v1/view") => {
            let version = conversation["draft"]["version"].clone();
            CALLS.lock().unwrap().push(("view".to_owned(), version.clone()));
            let view = json!({
                "conversation": { "id": conversation["id"], "version": conversation["version"], "current": true },
                "draft": if version.is_null() { Value::Null } else { json!({ "version": version }) },
                "candidates": conversation["candidates"],
            });
            (200, json!({ "view": view }))
        }
        ("POST", "/v1/candidate") => {
            let version = body["draftVersion"].clone();
            CALLS.lock().unwrap().push(("candidate".to_owned(), version.clone()));
            let build = json!({
                "draftVersion": version,
                "planDigest": digest('e'),
                "manifestDigest": digest('f'),
                "baseArtifactDigest": conversation["base"]["artifactDigest"],
                "catalogDigest": digest('c'),
                "contractDigest": digest('d'),
                "source": { "protocol": 1, "feature": conversation["feature"], "files": {} },
                "fixtures": { "fixtures": 1, "feature": conversation["feature"] },
            });
            (200, json!({ "response": { "kind": "build", "build": build } }))
        }
        _ => (404, json!({ "error": "not_found" })),
    };
    let bytes = serde_json::to_vec(&answer).unwrap();
    let input = ResponseSigningInput {
        key_id: KEY_ID,
        status,
        method: &request.method,
        path: &request.path,
        timestamp: request.header(HEADER_TIMESTAMP),
        nonce: request.header(HEADER_NONCE),
        request_body_sha256: &signing::body_sha256_hex(&request.body),
        response_body_sha256: &signing::body_sha256_hex(&bytes),
    };
    let key = ResponseKey::derive(&SECRET).unwrap();
    let mac = signing::sign_response(&key, &input.signing_string().unwrap());
    write(&mut stream, status, &bytes, Some(&mac)).await;
}

async fn write(stream: &mut TcpStream, status: u16, body: &[u8], mac: Option<&str>) {
    let mut head = format!(
        "HTTP/1.1 {status} X\r\ncontent-type: application/json\r\ncontent-length: {}\r\nconnection: close\r\n",
        body.len()
    );
    if let Some(mac) = mac {
        head.push_str(&format!(
            "x-eachform-response-signature: {mac}\r\n{HEADER_KEY_ID}: {KEY_ID}\r\n"
        ));
    }
    head.push_str("\r\n");
    let _ = stream.write_all(head.as_bytes()).await;
    let _ = stream.write_all(body).await;
    let _ = stream.shutdown().await;
}
