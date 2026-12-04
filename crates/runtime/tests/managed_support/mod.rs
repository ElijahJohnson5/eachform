//! Shared helpers for the managed-mode tests: SLH-DSA keys and signed documents built with
//! `eachform_protocol::signature`, artifacts made from the fixture bundle, a fake control plane
//! (raw HTTP/1.1 over loopback, so tests can cut a body short or drop a connection), and a
//! managed runtime on a manual clock with its private API on an ephemeral port.
//!
//! Every test drives the syncer explicitly (`sync_once`, `ack`) and moves the clock by hand: no
//! sleeps decide an outcome.
#![allow(
    dead_code,
    unreachable_pub,
    clippy::expect_used,
    clippy::panic,
    clippy::unwrap_used,
    reason = "test helpers; each test binary uses a different subset"
)]

use std::collections::{BTreeMap, BTreeSet, HashMap};
use std::net::SocketAddr;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::{Duration, SystemTime};

use eachform_protocol::signature::{
    EnvelopeSigner, FileSigner, KeyCertificate, Purpose, SignatureAlg, SignedEnvelope, Signer,
    SigningKeyFile, TrustRoot, certify,
};
use eachform_protocol::utc::{UnixSeconds, format_utc_seconds, now_unix_seconds};
use eachform_protocol::{
    ArtifactDescriptor, BlobRef, BuildProvenance, DigestRef, EnvironmentRef, FeatureManifest,
    InstallationSnapshot, ManifestRef, SnapshotInstallation, canonical_json, decode, digest_bytes,
    digest_json, installation_index_for,
};
use eachform_runtime::api::{self, ApiOptions, Runtime};
use eachform_runtime::clock::ManualClock;
use eachform_runtime::managed::{ManagedConfig, Syncer};
use eachform_runtime::sandbox::{EngineConfig, SandboxEngine};
use serde_json::{Value, json};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpListener;

use crate::support::{
    self, Fixture, Reply, Signing, TRACE_ID, response_mac_valid, send, sign_headers,
};

/// The app slug of the managed fixtures.
pub const APP: &str = "fieldservice";
/// The environment the runtime serves.
pub const ENV_ID: &str = "0193a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b";
/// Another environment.
pub const OTHER_ENV_ID: &str = "0193a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5c";
/// Its name (the contract's and the host context's `environment`).
pub const ENV_NAME: &str = "development";
/// Default lease of the test snapshots.
pub const LEASE: i64 = 3600;
/// The fixture's feature id.
pub const FEATURE: &str = "installation-compliance";

/// A root key, an online key certified by it, and the trust root that trusts the root.
pub struct Keys {
    pub root: FileSigner,
    pub online: EnvelopeSigner,
    /// The online key's private key file (to certify it again).
    pub online_key: SigningKeyFile,
    pub trust: TrustRoot,
}

impl Keys {
    /// Fresh keys; the online key is certified for every purpose from an hour ago for 30 days.
    #[must_use]
    pub fn new() -> Self {
        Self::with_root("test-root")
    }

    /// As [`Self::new`], with root key id `root_id`.
    #[must_use]
    pub fn with_root(root_id: &str) -> Self {
        let now = now_unix_seconds();
        Self::with_certificate_and_root(
            root_id,
            now - 3600,
            now + 30 * 86_400,
            &[Purpose::Artifact, Purpose::Snapshot, Purpose::Index],
        )
    }

    /// Fresh keys with a certificate valid in `[not_before, not_after)` for `purposes`.
    #[must_use]
    pub fn with_certificate(
        not_before: UnixSeconds,
        not_after: UnixSeconds,
        purposes: &[Purpose],
    ) -> Self {
        Self::with_certificate_and_root("test-root", not_before, not_after, purposes)
    }

    fn with_certificate_and_root(
        root_id: &str,
        not_before: UnixSeconds,
        not_after: UnixSeconds,
        purposes: &[Purpose],
    ) -> Self {
        let root = FileSigner::generate(root_id).unwrap();
        let trust = TrustRoot {
            protocol: 1,
            roots: vec![root.root_key()],
        };
        let online = FileSigner::generate("test-online").unwrap();
        let online_key = online.key_file();
        let online = certified(&root, online, not_before, not_after, purposes);
        Self {
            root,
            online,
            online_key,
            trust,
        }
    }

    /// Writes the trust root file and returns its path.
    pub fn write_trust_root(&self, dir: &Path) -> PathBuf {
        let path = dir.join("trust-root.json");
        std::fs::write(&path, serde_json::to_vec(&self.trust).unwrap()).unwrap();
        path
    }
}

/// `online` certified by `root`.
#[must_use]
pub fn certified(
    root: &FileSigner,
    online: FileSigner,
    not_before: UnixSeconds,
    not_after: UnixSeconds,
    purposes: &[Purpose],
) -> EnvelopeSigner {
    let certificate = certify(
        &KeyCertificate {
            protocol: 1,
            key_id: online.key_id().to_owned(),
            alg: SignatureAlg::SlhDsaSha2_128s,
            public_key: eachform_protocol::encoding::base64url_encode(online.public_key()),
            purposes: purposes.to_vec(),
            not_before: format_utc_seconds(not_before).unwrap(),
            not_after: format_utc_seconds(not_after).unwrap(),
            issuer: root.key_id().to_owned(),
        },
        root,
    )
    .unwrap();
    EnvelopeSigner::new(Box::new(online), certificate).unwrap()
}

/// A built artifact: its files (path → bytes), descriptor and manifest.
#[derive(Clone)]
pub struct Artifact {
    pub files: BTreeMap<String, Vec<u8>>,
    pub descriptor: ArtifactDescriptor,
    pub manifest: FeatureManifest,
}

impl Artifact {
    /// The artifact digest.
    #[must_use]
    pub fn digest(&self) -> String {
        digest_json(&self.descriptor).unwrap().as_str().to_owned()
    }

    /// Every file blob: digest → bytes.
    #[must_use]
    pub fn blobs(&self) -> Vec<(String, Vec<u8>)> {
        self.files
            .values()
            .map(|bytes| (digest_bytes(bytes).as_str().to_owned(), bytes.clone()))
            .collect()
    }

    /// The digest of the file at `path`.
    #[must_use]
    pub fn blob_digest(&self, path: &str) -> String {
        digest_bytes(&self.files[path]).as_str().to_owned()
    }
}

/// The fixture contract as the control plane stores it (canonical bytes), for app [`APP`].
#[must_use]
pub fn contract_bytes(fixture: &Fixture) -> Vec<u8> {
    let mut contract = fixture.json("contract.json");
    contract["appId"] = json!(APP);
    contract["environment"] = json!(ENV_NAME);
    canonical_json(&contract).unwrap()
}

/// The fixture bundle with the reference guard (denies [`support::denied_input`]) and the
/// `inspection-panel` panel, version 1.0.0.
#[must_use]
pub fn guarded_artifact(fixture: &Fixture) -> Artifact {
    artifact_from(fixture, "1.0.0")
}

/// The same feature without a guard, with its panel renamed `inspection-panel-v2`, version
/// 1.0.1: every guard evaluation is allowed and the slot's panel id tells the generations apart.
#[must_use]
pub fn unguarded_artifact() -> Artifact {
    let fixture = Fixture::new();
    let bundle = support::BUNDLE;
    let panel =
        std::fs::read(fixture.root().join(bundle).join("ui/inspection-panel.json")).unwrap();
    // Other bytes than the first panel (a blob of its own): compact JSON.
    let panel: Value = serde_json::from_slice(&panel).unwrap();
    let mut panel = serde_json::to_vec(&panel).unwrap();
    panel.extend_from_slice(b"\n\n");
    fixture.write(&format!("{bundle}/ui/inspection-panel-v2.json"), &panel);
    std::fs::remove_file(fixture.root().join(bundle).join("ui/inspection-panel.json")).unwrap();
    std::fs::remove_file(
        fixture
            .root()
            .join(bundle)
            .join("hooks/before-complete.wasm"),
    )
    .unwrap();
    fixture.edit_json(&format!("{bundle}/manifest.json"), |manifest| {
        manifest["version"] = json!("1.0.1");
        manifest["ui"]["job.details.sidebar"]["path"] = json!("ui/inspection-panel-v2.json");
        manifest["logic"] = json!({});
    });
    fixture.refresh_digests();
    artifact_from(&fixture, "1.0.1")
}

/// Every file of the fixture bundle as an artifact of version `version`.
#[must_use]
pub fn artifact_from(fixture: &Fixture, version: &str) -> Artifact {
    let dir = fixture.root().join(support::BUNDLE);
    let mut files = BTreeMap::new();
    collect(&dir, &dir, &mut files);
    let entries: BTreeMap<String, BlobRef> = files
        .iter()
        .map(|(path, bytes)| {
            (
                path.clone(),
                BlobRef {
                    digest: digest_bytes(bytes).as_str().to_owned(),
                    size: bytes.len() as u64,
                },
            )
        })
        .collect();
    let manifest_ref = &entries["manifest.json"];
    let manifest: FeatureManifest = decode(&files["manifest.json"]).unwrap();
    let report = b"{\"protocol\":1}";
    let descriptor = ArtifactDescriptor {
        protocol: 1,
        app: APP.to_owned(),
        feature: FEATURE.to_owned(),
        version: version.to_owned(),
        manifest: ManifestRef {
            path: "manifest.json".to_owned(),
            digest: manifest_ref.digest.clone(),
            size: manifest_ref.size,
        },
        files: entries,
        source: DigestRef {
            digest: digest_bytes(b"source").as_str().to_owned(),
        },
        contract: DigestRef {
            digest: digest_bytes(&contract_bytes(fixture)).as_str().to_owned(),
        },
        build: BuildProvenance {
            build_run_id: "0193a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5d".to_owned(),
            report: BlobRef {
                digest: digest_bytes(report).as_str().to_owned(),
                size: report.len() as u64,
            },
            toolchain: BTreeMap::from([("guest-sdk".to_owned(), "0.0.0".to_owned())]),
        },
    };
    Artifact {
        files,
        descriptor,
        manifest,
    }
}

fn collect(root: &Path, dir: &Path, files: &mut BTreeMap<String, Vec<u8>>) {
    for entry in std::fs::read_dir(dir).unwrap() {
        let entry = entry.unwrap();
        let path = entry.path();
        if path.is_dir() {
            collect(root, &path, files);
        } else {
            let relative = path
                .strip_prefix(root)
                .unwrap()
                .to_string_lossy()
                .into_owned();
            files.insert(relative, std::fs::read(&path).unwrap());
        }
    }
}

/// One installation of a snapshot: tenant, artifact, grants.
pub struct Install<'a> {
    pub tenant: &'a str,
    pub artifact: &'a Artifact,
    pub grants: &'a [&'a str],
}

/// What a snapshot generation is made of.
pub struct SnapshotSpec<'a> {
    pub generation: u64,
    pub environment_id: &'a str,
    pub issued_at: UnixSeconds,
    pub lease: i64,
    pub contract: &'a [u8],
    pub installs: Vec<Install<'a>>,
}

impl<'a> SnapshotSpec<'a> {
    /// Generation `generation` for [`ENV_ID`], issued at `now` with [`LEASE`].
    #[must_use]
    pub fn new(
        generation: u64,
        now: UnixSeconds,
        contract: &'a [u8],
        installs: Vec<Install<'a>>,
    ) -> Self {
        Self {
            generation,
            environment_id: ENV_ID,
            issued_at: now,
            lease: LEASE,
            contract,
            installs,
        }
    }

    /// The snapshot payload.
    #[must_use]
    pub fn payload(&self) -> InstallationSnapshot {
        let mut installations: Vec<SnapshotInstallation> = self
            .installs
            .iter()
            .map(|install| SnapshotInstallation {
                tenant: install.tenant.to_owned(),
                feature: install.artifact.descriptor.feature.clone(),
                artifact: install.artifact.digest(),
                grants: install.grants.iter().map(|g| (*g).to_owned()).collect(),
                collections: Vec::new(),
                collection_operations: None,
            })
            .collect();
        installations.sort_by(|a, b| (&a.tenant, &a.feature).cmp(&(&b.tenant, &b.feature)));
        let artifacts: BTreeSet<String> =
            installations.iter().map(|i| i.artifact.clone()).collect();
        InstallationSnapshot {
            protocol: 1,
            app: APP.to_owned(),
            environment: EnvironmentRef {
                id: self.environment_id.to_owned(),
                name: ENV_NAME.to_owned(),
            },
            generation: self.generation,
            issued_at: format_utc_seconds(self.issued_at).unwrap(),
            not_after: format_utc_seconds(self.issued_at + self.lease).unwrap(),
            contract: DigestRef {
                digest: digest_bytes(self.contract).as_str().to_owned(),
            },
            artifacts: artifacts.into_iter().collect(),
            installations,
        }
    }

    /// The signed `runtime-sync-response` bytes.
    #[must_use]
    pub fn sign(&self, keys: &Keys) -> Vec<u8> {
        self.sign_snapshot(&self.payload(), keys)
    }

    /// The signed `runtime-sync-response` bytes of `snapshot` (this spec's payload, edited), with
    /// the index derived from it and this spec's artifacts.
    #[must_use]
    pub fn sign_snapshot(&self, snapshot: &InstallationSnapshot, keys: &Keys) -> Vec<u8> {
        let manifests: BTreeMap<String, FeatureManifest> = self
            .installs
            .iter()
            .map(|install| (install.artifact.digest(), install.artifact.manifest.clone()))
            .collect();
        let index = installation_index_for(snapshot, &manifests).unwrap();
        sync_response(
            &keys.online.sign(snapshot).unwrap(),
            &keys.online.sign(&index).unwrap(),
        )
    }
}

/// `{"snapshot": …, "index": …}`.
#[must_use]
pub fn sync_response(snapshot: &SignedEnvelope, index: &SignedEnvelope) -> Vec<u8> {
    serde_json::to_vec(&json!({ "snapshot": snapshot, "index": index })).unwrap()
}

/// The signed artifact envelope bytes.
#[must_use]
pub fn sign_artifact(keys: &Keys, artifact: &Artifact) -> Vec<u8> {
    serde_json::to_vec(&keys.online.sign(&artifact.descriptor).unwrap()).unwrap()
}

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

/// A managed runtime with its API server, on a manual clock.
pub struct Managed {
    pub runtime: Runtime,
    pub syncer: Syncer,
    pub clock: ManualClock,
    pub addr: SocketAddr,
    shutdown: Option<tokio::sync::oneshot::Sender<()>>,
    task: Option<tokio::task::JoinHandle<std::io::Result<()>>>,
}

/// The settings for a runtime that syncs from `plane` into `cache_dir`.
#[must_use]
pub fn config(plane: &ControlPlane, keys: &Keys, dir: &Path, cache_dir: &Path) -> ManagedConfig {
    let credential = dir.join("credential");
    std::fs::write(&credential, "rt-test-credential\n").unwrap();
    ManagedConfig::new(
        plane.url(),
        ENV_ID.to_owned(),
        credential,
        keys.write_trust_root(dir),
        cache_dir.to_path_buf(),
    )
}

impl Managed {
    /// Starts a managed runtime (restoring whatever `config.cache_dir` holds) and its API.
    pub async fn start(config: ManagedConfig, clock: ManualClock) -> Self {
        Self::start_with_policy(config, clock, None).await
    }

    /// As [`Self::start`], with a kill switch file.
    pub async fn start_with_policy(
        config: ManagedConfig,
        clock: ManualClock,
        policy: Option<&Path>,
    ) -> Self {
        let mut engine = EngineConfig::default();
        // The compile probe's wall clock is a load backstop; CI machines running every test at
        // once can be slow (the CPU-time bound still applies).
        engine.compile.wall_time = Duration::from_secs(300);
        let engine = SandboxEngine::new(engine).unwrap();
        // The start floor (WP-P1R finding 6) compares wall-clock timestamps, and WSL2 steps the
        // wall clock backwards by up to ~0.5 s when it resyncs: a request signed just after start
        // could predate it and get a 401. These tests are not about the floor (runtime_api and
        // review_boundary_replay are), so it is set out of reach (docs/testing.md).
        let options = ApiOptions {
            accept_timestamps_from: Some(SystemTime::now() - Duration::from_secs(120)),
            ..support::test_options()
        };
        let runtime =
            Runtime::start_managed(support::keys(), engine, options, Arc::new(clock.clone()));
        if let Some(policy) = policy {
            runtime.set_kill_switch_file(policy);
        }
        let syncer = Syncer::start(runtime.clone(), config).await.unwrap();
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let (sender, receiver) = tokio::sync::oneshot::channel::<()>();
        let task = tokio::spawn(api::serve(runtime.clone(), listener, async {
            let _ = receiver.await;
        }));
        Self {
            runtime,
            syncer,
            clock,
            addr,
            shutdown: Some(sender),
            task: Some(task),
        }
    }

    /// Stops the API server.
    pub async fn stop(mut self) {
        if let Some(sender) = self.shutdown.take() {
            let _ = sender.send(());
        }
        if let Some(task) = self.task.take() {
            task.await.unwrap().unwrap();
        }
    }

    /// A signed request; the response must carry a valid MAC.
    pub async fn signed(&self, method: &str, path: &str, body: &[u8]) -> Reply {
        let mut signing = Signing::now(path, body);
        signing.method = method.to_owned();
        let reply = send(self.addr, method, path, &sign_headers(&signing), body).await;
        assert!(
            response_mac_valid(&signing, &reply),
            "{path}: response MAC (status {}, body {})",
            reply.status,
            String::from_utf8_lossy(&reply.body[..reply.body.len().min(512)])
        );
        reply
    }

    /// Evaluates the hook for `tenant` with `input`; the 200 outcome.
    pub async fn guard(&self, tenant: &str, input: &Value) -> Value {
        let reply = self
            .signed("POST", "/v1/evaluate-guard", &envelope(tenant, input))
            .await;
        assert_eq!(reply.status, 200, "{}", reply.text());
        drop(reply.document::<eachform_protocol::EvaluationOutcome>());
        reply.json()
    }

    /// Resolves the slot for `tenant`; the 200 resolution.
    pub async fn slot(&self, tenant: &str) -> Value {
        let reply = self
            .signed("POST", "/v1/resolve-slot", &slot_request(tenant))
            .await;
        assert_eq!(reply.status, 200, "{}", reply.text());
        drop(reply.document::<eachform_protocol::SlotResolution>());
        reply.json()
    }

    /// `GET /v1/health`.
    pub async fn health(&self) -> Value {
        let reply = send(self.addr, "GET", "/v1/health", &[], b"").await;
        assert_eq!(reply.status, 200);
        drop(reply.document::<eachform_protocol::RuntimeHealthReport>());
        reply.json()
    }
}

/// A guard envelope for [`APP`].
#[must_use]
pub fn envelope(tenant: &str, input: &Value) -> Vec<u8> {
    serde_json::to_vec(&json!({
        "protocol": 1,
        "hook": "job.beforeComplete",
        "hookVersion": "1.0.0",
        "context": {
            "appId": APP,
            "environment": ENV_NAME,
            "tenantId": tenant,
            "actor": { "id": "user_123", "roles": ["technician"] },
            "traceId": TRACE_ID
        },
        "input": input
    }))
    .unwrap()
}

/// A slot request for [`APP`].
#[must_use]
pub fn slot_request(tenant: &str) -> Vec<u8> {
    serde_json::to_vec(&json!({
        "protocol": 1,
        "slot": "job.details.sidebar",
        "slotVersion": "1.0.0",
        "context": {
            "appId": APP,
            "environment": ENV_NAME,
            "tenantId": tenant,
            "actor": { "id": "user_123", "roles": ["technician"] },
            "traceId": TRACE_ID
        },
        "slotContext": { "jobId": "job_123" }
    }))
    .unwrap()
}

/// Hook input the reference guard allows (standard, low value).
#[must_use]
pub fn allowed_input() -> Value {
    json!({
        "job": { "id": "job_1", "kind": "standard", "valueCents": 100, "status": "in_progress" },
        "evidence": { "verifiedPhotoRefs": [], "checklistComplete": false, "supervisorApproval": null }
    })
}

/// Everything most tests need: keys, the guarded and unguarded artifacts, the contract, a
/// control plane serving all of them, and a temporary directory.
pub struct World {
    pub keys: Keys,
    pub guarded: Artifact,
    pub unguarded: Artifact,
    pub contract: Vec<u8>,
    pub plane: ControlPlane,
    pub dir: tempfile::TempDir,
    pub now: UnixSeconds,
    _fixture: Fixture,
}

impl World {
    /// Builds the world.
    pub async fn new() -> Self {
        let keys = Keys::new();
        let fixture = Fixture::new();
        let guarded = guarded_artifact(&fixture);
        let unguarded = unguarded_artifact();
        let contract = contract_bytes(&fixture);
        let plane = ControlPlane::start().await;
        plane.publish_contract(&contract);
        plane.publish_artifact(&keys, &guarded);
        plane.publish_artifact(&keys, &unguarded);
        Self {
            keys,
            guarded,
            unguarded,
            contract,
            plane,
            dir: tempfile::tempdir().unwrap(),
            now: now_unix_seconds(),
            _fixture: fixture,
        }
    }

    /// The cache directory.
    #[must_use]
    pub fn cache_dir(&self) -> PathBuf {
        self.dir.path().join("cache")
    }

    /// The runtime settings.
    #[must_use]
    pub fn config(&self) -> ManagedConfig {
        config(&self.plane, &self.keys, self.dir.path(), &self.cache_dir())
    }

    /// Generation `generation` installing `artifact` for tenant A (`jobs.read`) and tenant C
    /// (no grants), signed and made the latest.
    pub fn publish(&self, generation: u64, artifact: &Artifact) -> Vec<u8> {
        let bytes = self.spec(generation, artifact).sign(&self.keys);
        self.plane.set_latest(bytes.clone());
        bytes
    }

    /// The spec of [`Self::publish`].
    #[must_use]
    pub fn spec<'a>(&'a self, generation: u64, artifact: &'a Artifact) -> SnapshotSpec<'a> {
        SnapshotSpec::new(
            generation,
            self.now,
            &self.contract,
            vec![
                Install {
                    tenant: "tenant-a",
                    artifact,
                    grants: &["jobs.read"],
                },
                Install {
                    tenant: "tenant-c",
                    artifact,
                    grants: &[],
                },
            ],
        )
    }

    /// A managed runtime on a clock at `self.now`.
    pub async fn runtime(&self) -> Managed {
        Managed::start(self.config(), ManualClock::new(self.now)).await
    }
}
