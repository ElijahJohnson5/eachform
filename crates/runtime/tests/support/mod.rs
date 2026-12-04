//! Shared helpers for the runtime API tests: a temporary copy of the fixture installation, a
//! server on an ephemeral port, and a minimal signed HTTP/1.1 client.
//!
//! The fixture bundle lives in `tests/fixtures/local/`. Its manifest carries placeholder digests:
//! [`Fixture::new`] copies the compiled reference guard (`mise run guests:build`) into the bundle
//! and rewrites every digest, because guard builds are not bit-for-bit reproducible.
#![allow(
    dead_code,
    unreachable_pub,
    clippy::expect_used,
    clippy::panic,
    clippy::unwrap_used,
    reason = "test helpers; each test binary uses a different subset"
)]

use std::net::SocketAddr;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use eachform_protocol::signing;
use eachform_protocol::{
    EvaluationOutcome, NavigationResolution, PageResolution, SlotResolution, WireDocument, decode,
    digest_bytes,
};
use eachform_runtime::api::{self, ApiOptions, Keys, Runtime};
use eachform_runtime::sandbox::{CompileBudget, EngineConfig, Limits, SandboxEngine};
use serde_json::Value;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpStream;

/// Key id the tests sign with.
pub const KEY_ID: &str = "test-key";
/// Its secret (32 bytes of 0x42).
pub const SECRET: [u8; 32] = [0x42; 32];
/// The fixture's app id (same as the shared protocol fixtures).
pub const APP_ID: &str = "app_01JDQ7Z8V4K2M9N3P5R7T9W1XY";
/// The fixture's generation.
pub const GENERATION: u64 = 7;
/// Trace id used in hand-built requests.
pub const TRACE_ID: &str = "4bf92f3577b34da6a3ce929d0e0e4736";
/// Bundle directory of the fixture feature, relative to the config directory.
pub const BUNDLE: &str = "features/installation-compliance";

/// `EACHFORM_RUNTIME_KEYS` value for [`KEY_ID`]/[`SECRET`].
#[must_use]
pub fn keys_spec() -> String {
    format!("{KEY_ID}:{}", "42".repeat(32))
}

/// The configured keys.
#[must_use]
pub fn keys() -> Keys {
    Keys::parse(&keys_spec()).unwrap()
}

/// Repository root.
#[must_use]
pub fn repo_root() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../..")
}

/// A shared protocol fixture's bytes (`protocol/fixtures/<path>`).
#[must_use]
pub fn protocol_fixture(path: &str) -> Vec<u8> {
    let path = repo_root().join("protocol/fixtures").join(path);
    std::fs::read(&path).unwrap_or_else(|e| panic!("{}: {e}", path.display()))
}

/// The compiled reference guard.
#[must_use]
pub fn reference_guard() -> Vec<u8> {
    let dir = std::env::var_os("EACHFORM_GUEST_WASM_DIR")
        .map_or_else(|| repo_root().join("target/guests"), PathBuf::from);
    let path = dir.join("before-complete.wasm");
    std::fs::read(&path).unwrap_or_else(|e| {
        panic!(
            "missing {} ({e}); run `mise run guests:build` first",
            path.display()
        )
    })
}

/// A temporary, writable copy of the fixture installation.
pub struct Fixture {
    dir: tempfile::TempDir,
}

impl Fixture {
    /// Copies `tests/fixtures/local`, adds the compiled guard and fixes the manifest digests.
    #[must_use]
    pub fn new() -> Self {
        let dir = tempfile::tempdir().unwrap();
        let source = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures/local");
        copy_dir(&source, dir.path());
        let fixture = Self { dir };
        fixture.write(
            &format!("{BUNDLE}/hooks/before-complete.wasm"),
            &reference_guard(),
        );
        fixture.refresh_digests();
        fixture
    }

    /// The config directory.
    #[must_use]
    pub fn root(&self) -> &Path {
        self.dir.path()
    }

    /// The config file.
    #[must_use]
    pub fn config_path(&self) -> PathBuf {
        self.root().join("eachform.local.json")
    }

    /// Writes a file relative to the config directory, creating directories.
    pub fn write(&self, relative: &str, bytes: &[u8]) {
        let path = self.root().join(relative);
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(path, bytes).unwrap();
    }

    /// Reads a JSON file relative to the config directory.
    #[must_use]
    pub fn json(&self, relative: &str) -> Value {
        serde_json::from_slice(&std::fs::read(self.root().join(relative)).unwrap()).unwrap()
    }

    /// Writes a JSON file relative to the config directory.
    pub fn write_json(&self, relative: &str, value: &Value) {
        self.write(relative, &serde_json::to_vec_pretty(value).unwrap());
    }

    /// Edits a JSON file in place.
    pub fn edit_json(&self, relative: &str, edit: impl FnOnce(&mut Value)) {
        let mut value = self.json(relative);
        edit(&mut value);
        self.write_json(relative, &value);
    }

    /// Sets every manifest file digest to the sha256 of the file's current bytes.
    pub fn refresh_digests(&self) {
        let manifest_path = format!("{BUNDLE}/manifest.json");
        let mut manifest = self.json(&manifest_path);
        let digest = |entry: &mut Value| {
            let path = entry["path"].as_str().unwrap().to_owned();
            let bytes = std::fs::read(self.root().join(BUNDLE).join(path)).unwrap();
            entry["digest"] = Value::String(digest_bytes(&bytes).as_str().to_owned());
        };
        for section in ["ui", "logic"] {
            manifest[section]
                .as_object_mut()
                .unwrap()
                .values_mut()
                .for_each(digest);
        }
        for single in ["storage", "tests"] {
            if let Some(entry) = manifest.get_mut(single) {
                digest(entry);
            }
        }
        if let Some(pages) = manifest.get_mut("pages").and_then(Value::as_object_mut) {
            for page in pages.values_mut() {
                digest(&mut page["ui"]);
            }
        }
        self.write_json(&manifest_path, &manifest);
    }

    /// A copy of the static `tests/fixtures/phase2-local` installation, unchanged (its digests and
    /// config pins are the committed ones): a guard-less Phase 2 bundle for tenant A (all
    /// grants) and tenant D (`jobs.read` only); the e2e tests run the binary against it.
    #[must_use]
    pub fn phase2_local() -> Self {
        let dir = tempfile::tempdir().unwrap();
        let source = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures/phase2-local");
        copy_dir(&source, dir.path());
        Self { dir }
    }

    /// The fixture with a Phase 2 bundle (`tests/fixtures/phase2`): the `inspections` collection,
    /// an inspection form that saves to it and calls `jobs.recordInspection`, and a button for
    /// the same action. Tenant A is granted `jobs.read`, `inspections.write` and the
    /// `inspections` collection; tenant D only `jobs.read` and the collection; tenant C nothing;
    /// tenant B has no installation.
    #[must_use]
    pub fn phase2() -> Self {
        let fixture = Self::new();
        let source = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures/phase2");
        for (from, to) in [
            ("storage.json", "storage.json"),
            ("inspection-panel.json", "ui/inspection-panel.json"),
        ] {
            fixture.write(
                &format!("{BUNDLE}/{to}"),
                &std::fs::read(source.join(from)).unwrap(),
            );
        }
        fixture.edit_json("contract.json", |contract| {
            contract["actions"]["jobs.recordInspection"] = serde_json::json!({
                "version": "1.0.0",
                "description": "Record a verified inspection checklist completion.",
                "input": "RecordInspectionInput",
                "output": "RecordInspectionOutput",
                "permissions": ["inspections.write"]
            });
            contract["schemas"]["RecordInspectionInput"] = serde_json::json!({
                "type": "object",
                "additionalProperties": false,
                "required": ["jobId", "complete"],
                "properties": {
                    "jobId": { "type": "string", "minLength": 1, "maxLength": 128 },
                    "complete": { "type": "boolean" }
                }
            });
            contract["schemas"]["RecordInspectionOutput"] = serde_json::json!({
                "type": "object",
                "additionalProperties": false,
                "required": ["recorded"],
                "properties": { "recorded": { "type": "boolean" } }
            });
        });
        fixture.edit_json(&format!("{BUNDLE}/manifest.json"), |manifest| {
            manifest["permissions"] = serde_json::json!(["jobs.read", "inspections.write"]);
            manifest["requires"]["actions"] =
                serde_json::json!({ "jobs.recordInspection": "^1.0.0" });
            manifest["storage"] = serde_json::json!({ "path": "storage.json", "digest": "" });
        });
        fixture.edit_json("eachform.local.json", |config| {
            config["installations"] = serde_json::json!([
                { "tenantId": "tenant-a", "feature": "installation-compliance", "grants": ["jobs.read", "inspections.write"], "collections": ["inspections"] },
                { "tenantId": "tenant-c", "feature": "installation-compliance", "grants": [] },
                { "tenantId": "tenant-d", "feature": "installation-compliance", "grants": ["jobs.read"], "collections": ["inspections"] }
            ]);
        });
        fixture.refresh_digests();
        fixture
    }
}

fn copy_dir(from: &Path, to: &Path) {
    std::fs::create_dir_all(to).unwrap();
    for entry in std::fs::read_dir(from).unwrap() {
        let entry = entry.unwrap();
        let target = to.join(entry.file_name());
        if entry.file_type().unwrap().is_dir() {
            copy_dir(&entry.path(), &target);
        } else {
            std::fs::copy(entry.path(), target).unwrap();
        }
    }
}

/// Options for tests: the production defaults, but sandbox wall clocks generous enough for a
/// saturated CI machine (fuel still bounds the work; see `docs/phase0/sandbox.md` §6 and
/// `docs/testing.md`).
#[must_use]
pub fn test_options() -> ApiOptions {
    ApiOptions {
        limits: Limits {
            timeout: Duration::from_secs(10),
            total_timeout: Duration::from_secs(20),
            ..Limits::default()
        },
        contract_deadlines: false,
        // Server-side timers a loaded machine must not reach unless a test is about them (those
        // tests set their own): with the 5 s defaults, a connection task first polled more than
        // 5 s after accept was closed as idle before its waiting request was read.
        keep_alive_idle_timeout: Duration::from_secs(60),
        header_read_timeout: Duration::from_secs(60),
        body_read_timeout: Duration::from_secs(60),
        request_timeout: Duration::from_secs(60),
        shutdown_grace: Duration::from_secs(2),
        ..ApiOptions::default()
    }
}

/// Variants of [`test_options`].
pub struct ApiOptionsExt;

impl ApiOptionsExt {
    /// [`test_options`] with a replay cache of `capacity` nonces.
    #[must_use]
    pub fn with_replay_capacity(capacity: usize) -> ApiOptions {
        ApiOptions {
            replay_capacity: capacity,
            ..test_options()
        }
    }
}

/// A runtime API server on an ephemeral loopback port.
pub struct Server {
    /// Listening address.
    pub addr: SocketAddr,
    /// The runtime (for reloads).
    pub runtime: Runtime,
    /// The installation it serves.
    pub fixture: Fixture,
    shutdown: Option<tokio::sync::oneshot::Sender<()>>,
    task: Option<tokio::task::JoinHandle<std::io::Result<()>>>,
}

impl Server {
    /// Starts a server for `fixture`.
    pub async fn start(fixture: Fixture) -> Self {
        Self::start_with(fixture, test_options()).await
    }

    /// Starts a server for `fixture` with `options`.
    pub async fn start_with(fixture: Fixture, options: ApiOptions) -> Self {
        let config = fixture.config_path();
        let runtime = tokio::task::spawn_blocking(move || {
            let engine = SandboxEngine::new(engine_config()).expect("engine");
            Runtime::start(&config, keys(), engine, options)
        })
        .await
        .unwrap()
        .unwrap_or_else(|e| panic!("fixture config refused: {e}"));
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let (sender, receiver) = tokio::sync::oneshot::channel::<()>();
        let task = tokio::spawn(api::serve(runtime.clone(), listener, async {
            let _ = receiver.await;
        }));
        Self {
            addr,
            runtime,
            fixture,
            shutdown: Some(sender),
            task: Some(task),
        }
    }

    /// Reloads the configuration (blocking work on a blocking thread).
    pub async fn reload(&self) -> Result<u64, String> {
        let runtime = self.runtime.clone();
        tokio::task::spawn_blocking(move || runtime.reload().map_err(|e| e.to_string()))
            .await
            .unwrap()
    }

    /// Stops the server and waits for it to drain.
    pub async fn stop(mut self) {
        if let Some(sender) = self.shutdown.take() {
            let _ = sender.send(());
        }
        if let Some(task) = self.task.take() {
            task.await.unwrap().unwrap();
        }
    }

    /// Sends a correctly signed POST.
    pub async fn post(&self, path: &str, body: &[u8]) -> Reply {
        self.post_signed(path, body).await.1
    }

    /// Sends a correctly signed POST and returns what was signed with the reply, so the
    /// response MAC can be checked ([`response_mac_valid`]).
    pub async fn post_signed(&self, path: &str, body: &[u8]) -> (Signing, Reply) {
        let signing = Signing::now(path, body);
        let reply = send(self.addr, "POST", path, &sign_headers(&signing), body).await;
        (signing, reply)
    }

    /// Sends a signed POST and decodes a 200 JSON body, which must carry a valid response MAC
    /// and be the route's canonical protocol document (`evaluation-outcome` or
    /// `slot-resolution`, see [`Reply::document`]).
    pub async fn post_ok(&self, path: &str, body: &[u8]) -> Value {
        let (signing, reply) = self.post_signed(path, body).await;
        assert_eq!(reply.status, 200, "{path}: {}", reply.text());
        assert!(response_mac_valid(&signing, &reply), "{path}: response MAC");
        match path {
            "/v1/evaluate-guard" => drop(reply.document::<EvaluationOutcome>()),
            "/v1/resolve-slot" => drop(reply.document::<SlotResolution>()),
            "/v1/resolve-navigation" => drop(reply.document::<NavigationResolution>()),
            "/v1/resolve-page" => drop(reply.document::<PageResolution>()),
            other => panic!("no protocol document for {other}"),
        }
        reply.json()
    }
}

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

/// A guard envelope for `tenant` with `input`, as bytes.
#[must_use]
pub fn envelope(tenant: &str, input: &Value) -> Vec<u8> {
    serde_json::to_vec(&serde_json::json!({
        "protocol": 1,
        "hook": "job.beforeComplete",
        "hookVersion": "1.0.0",
        "context": {
            "appId": APP_ID,
            "environment": "development",
            "tenantId": tenant,
            "actor": { "id": "user_123", "roles": ["technician"] },
            "traceId": TRACE_ID
        },
        "input": input
    }))
    .unwrap()
}

/// Hook input that the reference guard denies (commercial, over $5,000, no evidence).
#[must_use]
pub fn denied_input() -> Value {
    serde_json::json!({
        "job": { "id": "job_1", "kind": "commercial", "valueCents": 500_001, "status": "in_progress" },
        "evidence": { "verifiedPhotoRefs": [], "checklistComplete": false, "supervisorApproval": null }
    })
}

/// A slot request for `tenant`.
#[must_use]
pub fn slot_request(tenant: &str, slot_context: &Value) -> Vec<u8> {
    serde_json::to_vec(&serde_json::json!({
        "protocol": 1,
        "slot": "job.details.sidebar",
        "slotVersion": "1.0.0",
        "context": {
            "appId": APP_ID,
            "environment": "development",
            "tenantId": tenant,
            "actor": { "id": "user_123", "roles": ["technician"] },
            "traceId": TRACE_ID
        },
        "slotContext": slot_context
    }))
    .unwrap()
}

/// The trusted context of a signed request for `tenant`.
fn host_context(tenant: &str) -> Value {
    serde_json::json!({
        "appId": APP_ID,
        "environment": "development",
        "tenantId": tenant,
        "actor": { "id": "user_123", "roles": ["supervisor"] },
        "traceId": TRACE_ID
    })
}

/// A navigation request for `tenant` on the `custom.page` surface.
#[must_use]
pub fn navigation_request(tenant: &str) -> Vec<u8> {
    serde_json::to_vec(&serde_json::json!({
        "protocol": 1,
        "surface": "custom.page",
        "surfaceVersion": "1.0.0",
        "context": host_context(tenant)
    }))
    .unwrap()
}

/// A page request for `tenant` on the `custom.page` surface.
#[must_use]
pub fn page_request(tenant: &str, slug: &str, page_context: &Value) -> Vec<u8> {
    serde_json::to_vec(&serde_json::json!({
        "protocol": 1,
        "surface": "custom.page",
        "surfaceVersion": "1.0.0",
        "slug": slug,
        "context": host_context(tenant),
        "pageContext": page_context
    }))
    .unwrap()
}

/// Compile-probe wall clock for tests: a backstop a saturated machine cannot reach (the 30 s
/// default was, compiling the 2.4 MB reference guard at load 100). The CPU budget still bounds
/// every compile; tests about the wall budget set their own.
pub const TEST_COMPILE_WALL: Duration = Duration::from_secs(300);

/// Production engine settings with [`TEST_COMPILE_WALL`].
pub fn engine_config() -> EngineConfig {
    EngineConfig {
        compile: CompileBudget {
            wall_time: TEST_COMPILE_WALL,
            ..CompileBudget::default()
        },
        ..EngineConfig::default()
    }
}
