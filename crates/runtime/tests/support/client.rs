//! A minimal signed HTTP/1.1 client and response MAC checks.

use std::net::SocketAddr;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use eachform_protocol::{WireDocument, decode, signing};
use serde_json::Value;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpStream;

use super::{KEY_ID, SECRET};

/// What gets signed; fields can be tampered with individually.
#[derive(Debug, Clone)]
pub struct Signing {
    pub key_id: String,
    pub secret: Vec<u8>,
    pub method: String,
    pub path: String,
    pub timestamp: String,
    pub nonce: String,
    pub body: Vec<u8>,
}

impl Signing {
    /// A valid signing of `POST path` with `body` at the current time and a fresh nonce.
    #[must_use]
    pub fn now(path: &str, body: &[u8]) -> Self {
        Self {
            key_id: KEY_ID.into(),
            secret: SECRET.to_vec(),
            method: "POST".into(),
            path: path.into(),
            timestamp: now_ms().to_string(),
            nonce: fresh_nonce(),
            body: body.to_vec(),
        }
    }
}

/// The four auth headers for `signing`. The string to sign is assembled by hand (not with
/// `signing::signing_string`) so tests can also sign deliberately malformed fields.
#[must_use]
pub fn sign_headers(signing: &Signing) -> Vec<(String, String)> {
    let string_to_sign = format!(
        "{}\n{}\n{}\n{}\n{}\n",
        signing.method,
        signing.path,
        signing.timestamp,
        signing.nonce,
        signing::body_sha256_hex(&signing.body)
    );
    let signature = signing::sign(&signing.secret, &string_to_sign).unwrap();
    vec![
        (signing::HEADER_KEY_ID.into(), signing.key_id.clone()),
        (signing::HEADER_TIMESTAMP.into(), signing.timestamp.clone()),
        (signing::HEADER_NONCE.into(), signing.nonce.clone()),
        (signing::HEADER_SIGNATURE.into(), signature),
    ]
}

/// Whether `reply` carries a valid response MAC for the request `signing` describes, verified as
/// the SDK does (`protocol/README.md`, "Signed responses"): the echoed key id is the one the
/// request was signed with (exactly once), and `x-eachform-response-signature` (exactly once)
/// verifies over the status and the exact body bytes received.
#[must_use]
pub fn response_mac_valid(signing: &Signing, reply: &Reply) -> bool {
    let single = |name: &str| {
        let mut values = reply
            .headers
            .iter()
            .filter(|(n, _)| n.eq_ignore_ascii_case(name));
        match (values.next(), values.next()) {
            (Some((_, value)), None) => Some(value.as_str()),
            _ => None,
        }
    };
    if single(signing::HEADER_KEY_ID) != Some(signing.key_id.as_str()) {
        return false;
    }
    let Ok(key) = signing::ResponseKey::derive(&signing.secret) else {
        return false;
    };
    let response_body_sha256 = signing::body_sha256_hex(&reply.body);
    let input = signing::ResponseSigningInput {
        key_id: &signing.key_id,
        status: reply.status,
        method: &signing.method,
        path: &signing.path,
        timestamp: &signing.timestamp,
        nonce: &signing.nonce,
        request_body_sha256: &signing::body_sha256_hex(&signing.body),
        response_body_sha256: &response_body_sha256,
    }
    .signing_string();
    input.is_ok_and(|input| {
        signing::verify_response(&key, &input, single(signing::HEADER_RESPONSE_SIGNATURE))
    })
}

/// Whether `reply` has neither response MAC header.
#[must_use]
pub fn unsigned_response(reply: &Reply) -> bool {
    reply.header(signing::HEADER_RESPONSE_SIGNATURE).is_none()
        && reply.header(signing::HEADER_KEY_ID).is_none()
}

/// Current Unix time in milliseconds.
#[must_use]
pub fn now_ms() -> u64 {
    u64::try_from(
        SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_millis(),
    )
    .unwrap()
}

/// A unique 32-hex nonce.
#[must_use]
pub fn fresh_nonce() -> String {
    static COUNTER: AtomicU64 = AtomicU64::new(0);
    let count = COUNTER.fetch_add(1, Ordering::Relaxed);
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap()
        .subsec_nanos();
    format!("{:08x}{:08x}{count:016x}", std::process::id(), nanos)
}

/// A parsed HTTP response.
#[derive(Debug)]
pub struct Reply {
    pub status: u16,
    pub headers: Vec<(String, String)>,
    pub body: Vec<u8>,
}

impl Reply {
    /// Body as JSON.
    #[must_use]
    pub fn json(&self) -> Value {
        serde_json::from_slice(&self.body)
            .unwrap_or_else(|e| panic!("not JSON ({e}): {}", self.text()))
    }

    /// The body as the canonical protocol document `T`, checked exactly as a receiver would
    /// ([`eachform_protocol::decode`]: limits, strict parse, schema, semantic checks, typed decode).
    #[must_use]
    pub fn document<T: WireDocument>(&self) -> T {
        decode(&self.body)
            .unwrap_or_else(|e| panic!("not a `{}` ({e}): {}", T::DOCUMENT.name(), self.text()))
    }

    /// Body as text.
    #[must_use]
    pub fn text(&self) -> String {
        String::from_utf8_lossy(&self.body).into_owned()
    }

    /// A header value.
    #[must_use]
    pub fn header(&self, name: &str) -> Option<&str> {
        self.headers
            .iter()
            .find(|(n, _)| n.eq_ignore_ascii_case(name))
            .map(|(_, v)| v.as_str())
    }
}

/// Sends one request with `Content-Length` and `Connection: close`.
pub async fn send(
    addr: SocketAddr,
    method: &str,
    path: &str,
    headers: &[(String, String)],
    body: &[u8],
) -> Reply {
    let mut head = format!(
        "{method} {path} HTTP/1.1\r\nhost: runtime\r\nconnection: close\r\ncontent-type: application/json\r\ncontent-length: {}\r\n",
        body.len()
    );
    for (name, value) in headers {
        head.push_str(&format!("{name}: {value}\r\n"));
    }
    head.push_str("\r\n");
    let mut request = head.into_bytes();
    request.extend_from_slice(body);
    send_raw(addr, &request).await
}

/// Writes raw request bytes and reads the whole response. A write error (the server may close
/// early on a refused body) is ignored; the response is still read.
pub async fn send_raw(addr: SocketAddr, request: &[u8]) -> Reply {
    let mut stream = TcpStream::connect(addr).await.unwrap();
    let _ = stream.write_all(request).await;
    let mut response = Vec::new();
    let _ = tokio::time::timeout(Duration::from_secs(30), stream.read_to_end(&mut response)).await;
    parse_response(&response)
}

fn parse_response(bytes: &[u8]) -> Reply {
    let split = bytes
        .windows(4)
        .position(|w| w == b"\r\n\r\n")
        .unwrap_or_else(|| panic!("no HTTP response: {}", String::from_utf8_lossy(bytes)));
    let head = String::from_utf8_lossy(&bytes[..split]).into_owned();
    let mut lines = head.split("\r\n");
    let status: u16 = lines
        .next()
        .and_then(|line| line.split(' ').nth(1))
        .and_then(|code| code.parse().ok())
        .expect("status line");
    let headers: Vec<(String, String)> = lines
        .filter_map(|line| line.split_once(':'))
        .map(|(n, v)| (n.trim().to_owned(), v.trim().to_owned()))
        .collect();
    let body = bytes[split + 4..].to_vec();
    Reply {
        status,
        headers,
        body,
    }
}
