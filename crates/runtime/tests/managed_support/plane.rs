//! A fake control plane: raw HTTP/1.1 over loopback, so tests can cut a body short or drop a
//! connection.

use std::collections::{BTreeSet, HashMap};
use std::net::SocketAddr;
use std::sync::{Arc, Mutex};

use eachform_protocol::digest_bytes;
use eachform_protocol::signature::SignedEnvelope;
use serde_json::Value;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpListener;

use super::artifacts::{Artifact, sign_artifact};
use super::keys::Keys;

/// What the fake control plane serves and records.
#[derive(Default)]
pub struct PlaneState {
    /// Sync response bytes served by `snapshots/latest` (404 when `None`).
    pub latest: Option<Vec<u8>>,
    /// Artifact digest → envelope bytes.
    pub artifacts: HashMap<String, Vec<u8>>,
    /// Blob digest → bytes.
    pub blobs: HashMap<String, Vec<u8>>,
    /// Blobs whose body is cut in half and the connection closed.
    pub truncate: BTreeSet<String>,
    /// Every connection is closed without an answer.
    pub down: bool,
    /// Received ack bodies.
    pub acks: Vec<Value>,
    /// Received requests: (method, path, headers).
    pub requests: Vec<Request>,
}

/// A received request: method, path and headers (lower-case names).
pub type Request = (String, String, Vec<(String, String)>);

/// A fake control plane on loopback.
pub struct ControlPlane {
    pub addr: SocketAddr,
    pub state: Arc<Mutex<PlaneState>>,
    task: tokio::task::JoinHandle<()>,
}

impl Drop for ControlPlane {
    fn drop(&mut self) {
        self.task.abort();
    }
}

impl ControlPlane {
    /// Starts an empty control plane.
    pub async fn start() -> Self {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let state = Arc::new(Mutex::new(PlaneState::default()));
        let shared = Arc::clone(&state);
        let task = tokio::spawn(async move {
            loop {
                let Ok((stream, _)) = listener.accept().await else {
                    continue;
                };
                let state = Arc::clone(&shared);
                tokio::spawn(async move { serve_one(stream, state).await });
            }
        });
        Self { addr, state, task }
    }

    /// `http://127.0.0.1:<port>`.
    #[must_use]
    pub fn url(&self) -> String {
        format!("http://{}", self.addr)
    }

    /// Serves `artifact` (envelope signed by `keys`) and its blobs, and `contract`.
    pub fn publish_artifact(&self, keys: &Keys, artifact: &Artifact) {
        let envelope = sign_artifact(keys, artifact);
        let mut state = self.state.lock().unwrap();
        state.artifacts.insert(artifact.digest(), envelope);
        for (digest, bytes) in artifact.blobs() {
            state.blobs.insert(digest, bytes);
        }
    }

    /// Serves the contract blob.
    pub fn publish_contract(&self, contract: &[u8]) {
        self.state.lock().unwrap().blobs.insert(
            digest_bytes(contract).as_str().to_owned(),
            contract.to_vec(),
        );
    }

    /// Makes `bytes` the latest sync response.
    pub fn set_latest(&self, bytes: Vec<u8>) {
        self.state.lock().unwrap().latest = Some(bytes);
    }

    /// Takes the control plane down (or brings it back).
    pub fn set_down(&self, down: bool) {
        self.state.lock().unwrap().down = down;
    }

    /// The acks received so far.
    #[must_use]
    pub fn acks(&self) -> Vec<Value> {
        self.state.lock().unwrap().acks.clone()
    }

    /// The requests received so far.
    #[must_use]
    pub fn requests(&self) -> Vec<Request> {
        self.state.lock().unwrap().requests.clone()
    }
}

async fn serve_one(mut stream: tokio::net::TcpStream, state: Arc<Mutex<PlaneState>>) {
    let mut buffer = Vec::new();
    let head_end = loop {
        let mut chunk = [0_u8; 4096];
        let Ok(read) = stream.read(&mut chunk).await else {
            return;
        };
        if read == 0 {
            return;
        }
        buffer.extend_from_slice(&chunk[..read]);
        if let Some(position) = buffer.windows(4).position(|w| w == b"\r\n\r\n") {
            break position;
        }
    };
    let head = String::from_utf8_lossy(&buffer[..head_end]).into_owned();
    let mut lines = head.split("\r\n");
    let request_line = lines.next().unwrap_or_default().to_owned();
    let mut parts = request_line.split(' ');
    let method = parts.next().unwrap_or_default().to_owned();
    let path = parts.next().unwrap_or_default().to_owned();
    let headers: Vec<(String, String)> = lines
        .filter_map(|line| line.split_once(':'))
        .map(|(n, v)| (n.trim().to_ascii_lowercase(), v.trim().to_owned()))
        .collect();
    let length: usize = headers
        .iter()
        .find(|(n, _)| n == "content-length")
        .and_then(|(_, v)| v.parse().ok())
        .unwrap_or(0);
    let mut body = buffer[head_end + 4..].to_vec();
    while body.len() < length {
        let mut chunk = vec![0_u8; length - body.len()];
        let Ok(read) = stream.read(&mut chunk).await else {
            return;
        };
        if read == 0 {
            return;
        }
        body.extend_from_slice(&chunk[..read]);
    }

    let (status, payload, truncate, etag) = {
        let mut state = state.lock().unwrap();
        state
            .requests
            .push((method.clone(), path.clone(), headers.clone()));
        if state.down {
            return;
        }
        let authorized = headers
            .iter()
            .any(|(n, v)| n == "authorization" && v == "Bearer rt-test-credential");
        if !authorized {
            (401, Vec::new(), false, None)
        } else if method == "GET" && path == "/api/v1/runtime/snapshots/latest" {
            match &state.latest {
                None => (404, Vec::new(), false, None),
                Some(bytes) => {
                    let response: Value = serde_json::from_slice(bytes).unwrap();
                    let etag =
                        serde_json::from_value::<SignedEnvelope>(response["snapshot"].clone())
                            .ok()
                            .and_then(|envelope| envelope.envelope_digest().ok())
                            .map(|digest| digest.as_str().to_owned())
                            .unwrap_or_default();
                    let matches = headers.iter().any(|(n, v)| {
                        n == "if-none-match"
                            && v.split(',').any(|c| c.trim().trim_matches('"') == etag)
                    });
                    if matches {
                        (304, Vec::new(), false, Some(etag))
                    } else {
                        (200, bytes.clone(), false, Some(etag))
                    }
                }
            }
        } else if let Some(digest) = path.strip_prefix("/api/v1/runtime/artifacts/") {
            match state.artifacts.get(digest) {
                Some(bytes) => (200, bytes.clone(), false, None),
                None => (404, Vec::new(), false, None),
            }
        } else if let Some(digest) = path.strip_prefix("/api/v1/runtime/blobs/") {
            match state.blobs.get(digest) {
                Some(bytes) => (200, bytes.clone(), state.truncate.contains(digest), None),
                None => (404, Vec::new(), false, None),
            }
        } else if method == "POST" && path == "/api/v1/runtime/ack" {
            state.acks.push(serde_json::from_slice(&body).unwrap());
            (204, Vec::new(), false, None)
        } else {
            (404, Vec::new(), false, None)
        }
    };
    let mut response = format!(
        "HTTP/1.1 {status} X\r\nconnection: close\r\ncontent-length: {}\r\n",
        payload.len()
    );
    if let Some(etag) = etag {
        response.push_str(&format!("etag: \"{etag}\"\r\n"));
    }
    response.push_str("\r\n");
    let mut bytes = response.into_bytes();
    if truncate {
        bytes.extend_from_slice(&payload[..payload.len() / 2]);
    } else {
        bytes.extend_from_slice(&payload);
    }
    let _ = stream.write_all(&bytes).await;
    let _ = stream.shutdown().await;
}
