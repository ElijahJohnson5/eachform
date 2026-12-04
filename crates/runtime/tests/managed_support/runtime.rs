//! A managed runtime with its private API on an ephemeral port, on a manual clock, and the
//! requests the tests send it.

use std::net::SocketAddr;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::{Duration, SystemTime};

use eachform_protocol::utc::{UnixSeconds, now_unix_seconds};
use eachform_runtime::api;
use eachform_runtime::api::{ApiOptions, Runtime};
use eachform_runtime::clock::ManualClock;
use eachform_runtime::managed::{ManagedConfig, Syncer};
use eachform_runtime::sandbox::{EngineConfig, SandboxEngine};
use serde_json::{Value, json};
use tokio::net::TcpListener;

use super::artifacts::{
    Artifact, Install, SnapshotSpec, contract_bytes, guarded_artifact, unguarded_artifact,
};
use super::keys::Keys;
use super::plane::ControlPlane;
use super::{APP, ENV_ID, ENV_NAME};
use crate::support;
use crate::support::{Fixture, Reply, Signing, TRACE_ID, response_mac_valid, send, sign_headers};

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
