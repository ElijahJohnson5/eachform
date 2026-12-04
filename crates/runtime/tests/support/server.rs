//! Test options and a runtime API server on an ephemeral port.

use std::net::SocketAddr;
use std::time::Duration;

use eachform_protocol::{EvaluationOutcome, NavigationResolution, PageResolution, SlotResolution};
use eachform_runtime::api;
use eachform_runtime::api::{ApiOptions, Runtime};
use eachform_runtime::sandbox::{Limits, SandboxEngine};
use serde_json::Value;

use super::client::{Reply, Signing, response_mac_valid, send, sign_headers};
use super::fixture::Fixture;
use super::{engine_config, keys};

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
