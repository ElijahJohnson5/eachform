//! The lease loop against an in-test fake control plane (phase 3 shared contracts §9). The
//! builds are stubbed except in the last test, which runs a real build (Docker-backed).

#![allow(
    clippy::expect_used,
    clippy::panic,
    clippy::print_stderr,
    clippy::unwrap_used,
    reason = "test code: helpers outside #[test] functions too"
)]

mod support;

use support::NOT_HUNG;

use std::collections::{BTreeMap, VecDeque};
use std::convert::Infallible;
use std::net::SocketAddr;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use eachform_build_worker::control::{
    Client, Job, Lease, LoopConfig, Processed, Runner, Shutdown, drive_shutdown, run_loop,
};
use eachform_build_worker::diag::Diagnostic;
use eachform_build_worker::pipeline::{Artifact, BuildResult, rejected};
use eachform_build_worker::report::{
    self, ArtifactDescriptor, BuildProvenance, BuildReport, DigestRef, ManifestRef, Outcome,
};
use eachform_protocol::{canonical_json, digest_bytes};
use http_body_util::{BodyExt as _, Full};
use hyper::body::{Bytes, Incoming};
use hyper::{Request, Response, StatusCode};
use hyper_util::rt::TokioIo;
use serde_json::{Value, json};
use tokio::sync::watch;

const CREDENTIAL: &str = "test-build-credential";

/// A build run id (UUIDv7, as the control plane issues them).
fn id(n: u32) -> String {
    format!("0193a1b2-c3d4-7e5f-8a9b-{n:012x}")
}

/// What the fake control plane saw and will answer.
#[derive(Default)]
struct State {
    leases: VecDeque<Value>,
    lease_requests: u32,
    heartbeats: u32,
    heartbeat_status: Option<u16>,
    blob_failures: u32,
    complete_failures: u32,
    blobs: BTreeMap<String, Vec<u8>>,
    completions: Vec<(String, Value)>,
    unauthorized: u32,
    trace_ids: Vec<String>,
}

type Shared = Arc<Mutex<State>>;

async fn serve(state: Shared) -> SocketAddr {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    tokio::spawn(async move {
        loop {
            let Ok((stream, _)) = listener.accept().await else {
                return;
            };
            let state = Arc::clone(&state);
            tokio::spawn(async move {
                let service = hyper::service::service_fn(move |request| {
                    let state = Arc::clone(&state);
                    async move { Ok::<_, Infallible>(handle(&state, request).await) }
                });
                let _ignored = hyper::server::conn::http1::Builder::new()
                    .serve_connection(TokioIo::new(stream), service)
                    .await;
            });
        }
    });
    addr
}

fn reply(status: u16, body: &Value) -> Response<Full<Bytes>> {
    let mut response = Response::new(Full::new(Bytes::from(serde_json::to_vec(body).unwrap())));
    *response.status_mut() = StatusCode::from_u16(status).unwrap();
    response
}

async fn handle(state: &Shared, request: Request<Incoming>) -> Response<Full<Bytes>> {
    let authorized = request
        .headers()
        .get("authorization")
        .is_some_and(|v| v.as_bytes() == format!("Bearer {CREDENTIAL}").as_bytes());
    let trace = request
        .headers()
        .get("x-trace-id")
        .and_then(|v| v.to_str().ok())
        .unwrap_or_default()
        .to_owned();
    let lease_token = request
        .headers()
        .get("x-eachform-lease-token")
        .and_then(|v| v.to_str().ok())
        .unwrap_or_default()
        .to_owned();
    let method = request.method().clone();
    let path = request.uri().path().to_owned();
    let body = request.into_body().collect().await.unwrap().to_bytes();
    let mut state = state.lock().unwrap();
    state.trace_ids.push(trace);
    if !authorized {
        state.unauthorized += 1;
        return reply(401, &json!({}));
    }
    let rest = path
        .strip_prefix("/api/v1/build-worker")
        .unwrap_or_default();
    let segments: Vec<&str> = rest.trim_start_matches('/').split('/').collect();
    match (method.as_str(), segments.as_slice()) {
        ("POST", ["lease"]) => {
            state.lease_requests += 1;
            let request: Value = serde_json::from_slice(&body).unwrap();
            assert!(request["workerId"].is_string());
            match state.leases.pop_front() {
                Some(lease) => reply(200, &lease),
                None => Response::builder()
                    .status(204)
                    .body(Full::new(Bytes::new()))
                    .unwrap(),
            }
        }
        ("POST", ["builds", _, "heartbeat"]) => {
            state.heartbeats += 1;
            let status = state.heartbeat_status.unwrap_or(200);
            reply(status, &json!({ "leaseExpiresAt": "2026-12-03T12:00:00Z" }))
        }
        ("PUT", ["builds", id, "blobs", digest]) => {
            if lease_token != format!("token-{id}") {
                return reply(409, &json!({}));
            }
            if state.blob_failures > 0 {
                state.blob_failures -= 1;
                return reply(503, &json!({}));
            }
            assert_eq!(digest_bytes(&body).as_str(), *digest, "blob digest");
            state.blobs.insert((*digest).to_owned(), body.to_vec());
            reply(204, &json!({}))
        }
        ("POST", ["builds", id, "complete"]) => {
            if state.complete_failures > 0 {
                state.complete_failures -= 1;
                return reply(502, &json!({}));
            }
            let completion: Value = serde_json::from_slice(&body).unwrap();
            // The server's checks: the report and every descriptor blob were uploaded with
            // their digest and size, and the report's outcome is the completion's.
            let report = state
                .blobs
                .get(completion["report"]["digest"].as_str().unwrap())
                .expect("report blob not uploaded");
            assert_eq!(
                report.len() as u64,
                completion["report"]["size"].as_u64().unwrap()
            );
            let report: Value = serde_json::from_slice(report).unwrap();
            assert_eq!(report["outcome"], completion["outcome"]);
            if let Some(files) = completion["descriptor"]["files"].as_object() {
                for entry in files.values() {
                    let digest = entry["digest"].as_str().unwrap();
                    let blob = state
                        .blobs
                        .get(digest)
                        .expect("descriptor blob not uploaded");
                    assert_eq!(blob.len() as u64, entry["size"].as_u64().unwrap());
                }
            }
            state.completions.push(((*id).to_owned(), completion));
            reply(204, &json!({}))
        }
        _ => reply(404, &json!({})),
    }
}

/// A runner that returns `result` after `delay` and once no longer `held`, or a retryable
/// failure once cancelled.
struct Stub {
    result: BuildResult,
    delay: Duration,
    /// While set, a started build keeps running (the test decides when it may finish).
    held: AtomicBool,
    jobs: Mutex<Vec<String>>,
}

impl Stub {
    /// Waits until `count` builds have started.
    async fn started(&self, count: usize) {
        let since = std::time::Instant::now();
        while self.jobs.lock().unwrap().len() < count {
            assert!(since.elapsed() < NOT_HUNG, "no build started");
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    }
}

impl Runner for Stub {
    fn run(&self, job: &Job, cancel: &AtomicBool) -> BuildResult {
        self.jobs.lock().unwrap().push(job.build_run_id.clone());
        let deadline = std::time::Instant::now() + self.delay;
        while std::time::Instant::now() < deadline || self.held.load(Ordering::SeqCst) {
            if cancel.load(Ordering::SeqCst) {
                let mut cancelled =
                    rejected(vec![Diagnostic::error("internal.sandbox", "cancelled")]);
                cancelled.retryable = true;
                return cancelled;
            }
            std::thread::sleep(Duration::from_millis(10));
        }
        self.result.clone()
    }
}

fn succeeded() -> BuildResult {
    let report = BuildReport {
        protocol: 1,
        outcome: Outcome::Succeeded,
        stages: Vec::new(),
        diagnostics: Vec::new(),
        tests: Vec::new(),
        reproducible: Some(true),
        evidence: Vec::new(),
    };
    let report_json = canonical_json(&report).unwrap();
    let files: BTreeMap<String, Vec<u8>> = [
        ("manifest.json".to_owned(), b"{\"id\":\"x\"}".to_vec()),
        ("hooks/a.wasm".to_owned(), b"\0asm\x01\0\0\0".to_vec()),
    ]
    .into_iter()
    .collect();
    let descriptor = ArtifactDescriptor {
        protocol: 1,
        app: "fieldservice".into(),
        feature: "installation-compliance".into(),
        version: "1.1.0".into(),
        manifest: ManifestRef {
            path: "manifest.json".into(),
            digest: digest_bytes(&files["manifest.json"]).as_str().to_owned(),
            size: files["manifest.json"].len() as u64,
        },
        files: files
            .iter()
            .map(|(p, b)| (p.clone(), report::blob_ref(b)))
            .collect(),
        source: DigestRef {
            digest: digest_bytes(b"source").as_str().to_owned(),
        },
        contract: DigestRef {
            digest: digest_bytes(b"contract").as_str().to_owned(),
        },
        build: BuildProvenance {
            build_run_id: id(99),
            report: report::blob_ref(&report_json),
            toolchain: report::toolchain(
                "1.7.0",
                "133",
                digest_bytes(b"sdk").as_str(),
                digest_bytes(b"image").as_str(),
            ),
        },
    };
    report::check_descriptor(&descriptor).unwrap();
    let descriptor_json = report::descriptor_json(&descriptor).unwrap();
    BuildResult {
        report,
        report_json,
        artifact: Some(Artifact {
            digest: digest_bytes(&descriptor_json).as_str().to_owned(),
            descriptor,
            descriptor_json,
            files,
        }),
        retryable: false,
    }
}

fn lease(id: &str, source: &Value, contract: &Value) -> Value {
    json!({
        "buildRunId": id,
        "leaseToken": format!("token-{id}"),
        "leaseExpiresAt": "2026-12-03T12:00:00Z",
        "attempt": 1,
        "feature": "installation-compliance",
        "app": "fieldservice",
        "source": source,
        "contract": contract,
    })
}

/// A valid lease of the example feature (the stub runners never build it).
fn stub_lease(id: &str) -> Value {
    let source = support::example();
    let source: Value = serde_json::from_slice(&source.to_canonical_json().unwrap()).unwrap();
    let contract: Value = serde_json::from_slice(&support::contract()).unwrap();
    lease(id, &source, &contract)
}

fn config(addr: SocketAddr, dir: &tempfile::TempDir) -> LoopConfig {
    let credential = dir.path().join("credential");
    std::fs::write(&credential, format!("{CREDENTIAL}\n")).unwrap();
    let mut config = LoopConfig::new(
        &format!("http://{addr}"),
        &credential,
        "worker-test".into(),
        false,
    )
    .unwrap();
    config.poll_interval = Duration::from_millis(20);
    config.heartbeat_interval = Duration::from_millis(50);
    config.max_backoff = Duration::from_millis(100);
    config.request_timeout = Duration::from_secs(10);
    config
}

/// Runs the loop until `processed` builds were processed (then drains), or `limit` passes.
async fn run(
    state: &Shared,
    runner: Arc<Stub>,
    processed: usize,
    limit: Duration,
) -> Vec<(String, Processed)> {
    let addr = serve(Arc::clone(state)).await;
    let dir = tempfile::tempdir().unwrap();
    let config = config(addr, &dir);
    let client = Client::new(&config).unwrap();
    let (shutdown, receiver) = watch::channel(Shutdown::Running);
    let seen = Arc::new(Mutex::new(Vec::new()));
    let observer = {
        let seen = Arc::clone(&seen);
        move |id: &str, outcome: &Processed| {
            let mut seen = seen.lock().unwrap();
            seen.push((id.to_owned(), outcome.clone()));
            if seen.len() >= processed {
                let _ignored = shutdown.send(Shutdown::Drain);
            }
        }
    };
    tokio::time::timeout(limit, run_loop(runner, client, config, receiver, observer))
        .await
        .expect("the loop did not finish in time");
    seen.lock().unwrap().clone()
}

fn stub(result: BuildResult, delay: Duration) -> Arc<Stub> {
    Arc::new(Stub {
        result,
        delay,
        held: AtomicBool::new(false),
        jobs: Mutex::new(Vec::new()),
    })
}

/// A stub whose builds run until released (`held` cleared) or cancelled.
fn held(result: BuildResult) -> Arc<Stub> {
    let stub = stub(result, Duration::ZERO);
    stub.held.store(true, Ordering::SeqCst);
    stub
}

#[tokio::test]
async fn a_leased_build_is_uploaded_and_completed() {
    let state: Shared = Arc::default();
    state.lock().unwrap().leases.push_back(stub_lease(&id(1)));
    let result = succeeded();
    let runner = stub(result.clone(), Duration::from_millis(200));
    let seen = run(&state, Arc::clone(&runner), 1, NOT_HUNG).await;
    assert_eq!(seen, [(id(1), Processed::Completed(Outcome::Succeeded))]);
    let state = state.lock().unwrap();
    assert_eq!(state.unauthorized, 0);
    assert!(state.heartbeats >= 1, "no heartbeat during a 200 ms build");
    assert!(
        state
            .trace_ids
            .iter()
            .all(|t| t.len() == 32 && t.bytes().all(|b| b.is_ascii_hexdigit()))
    );
    // Every artifact file and the report, content-addressed.
    let artifact = result.artifact.as_ref().unwrap();
    for bytes in artifact.files.values().chain([&result.report_json]) {
        assert_eq!(state.blobs.get(digest_bytes(bytes).as_str()), Some(bytes));
    }
    let (run_id, completion) = &state.completions[0];
    assert_eq!(run_id, &id(1));
    assert_eq!(completion["leaseToken"], format!("token-{}", id(1)));
    assert_eq!(completion["outcome"], "succeeded");
    assert_eq!(
        completion["descriptor"],
        serde_json::to_value(&artifact.descriptor).unwrap()
    );
    assert_eq!(
        completion["report"],
        json!(report::blob_ref(&result.report_json))
    );
}

#[tokio::test]
async fn transient_errors_are_retried() {
    let state: Shared = Arc::default();
    {
        let mut state = state.lock().unwrap();
        state.leases.push_back(stub_lease(&id(2)));
        state.blob_failures = 2;
        state.complete_failures = 1;
    }
    let runner = stub(succeeded(), Duration::ZERO);
    let seen = run(&state, runner, 1, NOT_HUNG).await;
    assert_eq!(seen[0].1, Processed::Completed(Outcome::Succeeded));
    assert_eq!(state.lock().unwrap().completions.len(), 1);
}

#[tokio::test]
async fn a_lost_lease_cancels_the_build_and_completes_nothing() {
    let state: Shared = Arc::default();
    {
        let mut state = state.lock().unwrap();
        state.leases.push_back(stub_lease(&id(3)));
        state.heartbeat_status = Some(409);
    }
    let runner = held(succeeded());
    let seen = run(&state, runner, 1, NOT_HUNG).await;
    assert_eq!(seen[0].1, Processed::LeaseLost);
    let state = state.lock().unwrap();
    assert!(state.completions.is_empty());
    assert!(state.blobs.is_empty());
}

#[tokio::test]
async fn environment_failures_are_left_to_expire() {
    let state: Shared = Arc::default();
    state.lock().unwrap().leases.push_back(stub_lease(&id(4)));
    let mut failed = rejected(vec![Diagnostic::error(
        "internal.sandbox",
        "docker is down",
    )]);
    failed.retryable = true;
    let seen = run(&state, stub(failed, Duration::ZERO), 1, NOT_HUNG).await;
    assert_eq!(seen[0].1, Processed::Abandoned);
    assert!(state.lock().unwrap().completions.is_empty());
}

#[tokio::test]
async fn failed_builds_complete_with_their_report_only() {
    let state: Shared = Arc::default();
    state.lock().unwrap().leases.push_back(stub_lease(&id(5)));
    let failed = rejected(vec![Diagnostic::error("source.invalid", "bad source")]);
    let seen = run(&state, stub(failed, Duration::ZERO), 1, NOT_HUNG).await;
    assert_eq!(seen[0].1, Processed::Completed(Outcome::Failed));
    let state = state.lock().unwrap();
    let completion = &state.completions[0].1;
    assert_eq!(completion["outcome"], "failed");
    assert!(completion.get("descriptor").is_none());
    let report: Value =
        serde_json::from_slice(&state.blobs[completion["report"]["digest"].as_str().unwrap()])
            .unwrap();
    assert_eq!(report["diagnostics"][0]["code"], "source.invalid");
}

#[tokio::test]
async fn malformed_leases_are_skipped_and_the_loop_goes_on() {
    let state: Shared = Arc::default();
    {
        let mut state = state.lock().unwrap();
        let mut bad_id = stub_lease("x");
        bad_id["buildRunId"] = json!("../../admin");
        let mut extra = stub_lease(&id(6));
        extra["unexpected"] = json!(true);
        state.leases.push_back(bad_id);
        state.leases.push_back(extra);
        state.leases.push_back(json!([1, 2, 3]));
        state.leases.push_back(stub_lease(&id(7)));
    }
    let runner = stub(succeeded(), Duration::ZERO);
    let seen = run(&state, Arc::clone(&runner), 1, NOT_HUNG).await;
    assert_eq!(seen, [(id(7), Processed::Completed(Outcome::Succeeded))]);
    assert_eq!(*runner.jobs.lock().unwrap(), [id(7)]);
}

#[tokio::test]
async fn shutdown_drains_then_cancels() {
    // Drain: the running build finishes and completes, and no new lease is taken.
    let state: Shared = Arc::default();
    {
        let mut state = state.lock().unwrap();
        state.leases.push_back(stub_lease(&id(8)));
        state.leases.push_back(stub_lease(&id(9)));
    }
    let addr = serve(Arc::clone(&state)).await;
    let dir = tempfile::tempdir().unwrap();
    let config = config(addr, &dir);
    let client = Client::new(&config).unwrap();
    // The build is held until after the drain request, so the drain always arrives mid-build
    // (a fixed sleep raced the lease on a loaded machine).
    let runner = held(succeeded());
    let (shutdown, receiver) = watch::channel(Shutdown::Running);
    let task = tokio::spawn(run_loop(
        Arc::clone(&runner),
        client.clone(),
        config.clone(),
        receiver,
        |_, _| {},
    ));
    runner.started(1).await;
    shutdown.send(Shutdown::Drain).unwrap();
    runner.held.store(false, Ordering::SeqCst);
    tokio::time::timeout(NOT_HUNG, task).await.unwrap().unwrap();
    assert_eq!(state.lock().unwrap().completions.len(), 1);
    assert_eq!(runner.jobs.lock().unwrap().len(), 1);

    // Now: the running build (never released) is cancelled and nothing is completed.
    let runner = held(succeeded());
    let (shutdown, receiver) = watch::channel(Shutdown::Running);
    let task = tokio::spawn(run_loop(
        Arc::clone(&runner),
        client,
        config,
        receiver,
        |_, _| {},
    ));
    runner.started(1).await;
    shutdown.send(Shutdown::Now).unwrap();
    tokio::time::timeout(NOT_HUNG, task).await.unwrap().unwrap();
    assert_eq!(state.lock().unwrap().completions.len(), 1);
    assert_eq!(runner.jobs.lock().unwrap().len(), 1);
}

#[test]
fn a_source_for_another_feature_is_refused() {
    let contract: Value = serde_json::from_slice(&support::contract()).unwrap();
    let lease: Lease = serde_json::from_value(lease(
        &id(10),
        &json!({ "protocol": 1, "feature": "other-feature", "files": {} }),
        &contract,
    ))
    .unwrap();
    let job = Job::from_lease(&lease);
    assert_eq!(job.source.unwrap_err().code, "source.invalid");
}

#[test]
fn plain_http_is_only_for_loopback() {
    let dir = tempfile::tempdir().unwrap();
    let credential = dir.path().join("credential");
    std::fs::write(&credential, CREDENTIAL).unwrap();
    assert!(LoopConfig::new("http://control.example.com", &credential, "w".into(), false).is_err());
    assert!(LoopConfig::new("http://control.example.com", &credential, "w".into(), true).is_ok());
    assert!(
        LoopConfig::new(
            "https://control.example.com",
            &credential,
            "w".into(),
            false
        )
        .is_ok()
    );
    std::fs::write(&credential, "").unwrap();
    assert!(LoopConfig::new("http://127.0.0.1:1", &credential, "w".into(), false).is_err());
}

/// The real pipeline behind the loop: the example builds and completes with every blob.
#[tokio::test(flavor = "multi_thread")]
async fn a_real_build_completes_through_the_loop() {
    if !support::docker_tests() {
        return;
    }
    let source = support::example();
    let source: Value = serde_json::from_slice(&source.to_canonical_json().unwrap()).unwrap();
    let contract: Value = serde_json::from_slice(&support::contract()).unwrap();
    let state: Shared = Arc::default();
    state
        .lock()
        .unwrap()
        .leases
        .push_back(lease(&id(11), &source, &contract));
    let addr = serve(Arc::clone(&state)).await;
    let dir = tempfile::tempdir().unwrap();
    let config = config(addr, &dir);
    let client = Client::new(&config).unwrap();
    let label = support::label("lease");
    let builder = tokio::task::spawn_blocking(move || {
        support::builder(
            support::sandbox_config(&label, Duration::from_secs(180)),
            false,
        )
    })
    .await
    .unwrap();
    let (shutdown, receiver) = watch::channel(Shutdown::Running);
    let seen = Arc::new(Mutex::new(Vec::new()));
    let observer = {
        let seen = Arc::clone(&seen);
        move |id: &str, outcome: &Processed| {
            seen.lock().unwrap().push((id.to_owned(), outcome.clone()));
            let _ignored = shutdown.send(Shutdown::Drain);
        }
    };
    tokio::time::timeout(
        Duration::from_secs(300),
        run_loop(Arc::new(builder), client, config, receiver, observer),
    )
    .await
    .unwrap();
    let state = state.lock().unwrap();
    assert_eq!(
        seen.lock().unwrap()[0].1,
        Processed::Completed(Outcome::Succeeded),
        "{:#?}",
        state.completions.first().map(|c| &c.1["report"])
    );
    let completion = &state.completions[0].1;
    assert_eq!(completion["descriptor"]["app"], "fieldservice");
    assert_eq!(completion["descriptor"]["build"]["buildRunId"], id(11));
    assert_eq!(
        completion["descriptor"]["build"]["report"],
        completion["report"]
    );
}

/// P3X-2: the drain after the first SIGTERM is bounded. Without a second signal, the running
/// build is cancelled once the drain period is over; a second signal cancels it at once.
#[tokio::test]
async fn the_drain_after_a_signal_is_bounded() {
    // Signals come from a channel; a closed channel is a signal that never comes.
    let run = |drain: Duration| {
        let (signal, signals) = tokio::sync::mpsc::unbounded_channel::<()>();
        let signals = Arc::new(tokio::sync::Mutex::new(signals));
        let next = move || {
            let signals = Arc::clone(&signals);
            async move {
                match signals.lock().await.recv().await {
                    Some(()) => Ok(()),
                    None => std::future::pending().await,
                }
            }
        };
        let (shutdown, levels) = watch::channel(Shutdown::Running);
        let task = tokio::spawn(drive_shutdown(next, shutdown, drain));
        (signal, levels, task)
    };

    // One signal: drain, then cancel when the (short) drain period is over.
    let (signal, mut levels, task) = run(Duration::from_millis(50));
    signal.send(()).unwrap();
    tokio::time::timeout(NOT_HUNG, levels.wait_for(|level| *level == Shutdown::Now))
        .await
        .expect("the drain was not bounded")
        .unwrap();
    tokio::time::timeout(NOT_HUNG, task).await.unwrap().unwrap();

    // A second signal cancels long before a (here: hour-long) drain period ends.
    let (signal, mut levels, task) = run(Duration::from_secs(3600));
    signal.send(()).unwrap();
    tokio::time::timeout(NOT_HUNG, levels.wait_for(|level| *level == Shutdown::Drain))
        .await
        .unwrap()
        .unwrap();
    signal.send(()).unwrap();
    tokio::time::timeout(NOT_HUNG, levels.wait_for(|level| *level == Shutdown::Now))
        .await
        .unwrap()
        .unwrap();
    tokio::time::timeout(NOT_HUNG, task).await.unwrap().unwrap();
}
