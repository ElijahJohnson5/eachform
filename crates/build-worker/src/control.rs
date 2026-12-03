//! The control-plane client and the lease loop (phase 3 shared contracts §9 as P3-M implemented
//! it in `apps/management/src/actions/build_worker.rs`; P3-P's canonical bodies may still rename
//! things).
//!
//! | Request                                               | Body → response                                                                     |
//! | ----------------------------------------------------- | ----------------------------------------------------------------------------------- |
//! | `POST /api/v1/build-worker/lease`                     | `{ workerId }` → `200` [`Lease`] or `204` (no job)                                  |
//! | `POST /api/v1/build-worker/builds/{id}/heartbeat`     | `{ leaseToken }` → `{ leaseExpiresAt }`; `409` when the lease is lost               |
//! | `PUT /api/v1/build-worker/builds/{id}/blobs/{digest}` | the bytes, lease token in `x-adaptive-lease-token` → `204`                          |
//! | `POST /api/v1/build-worker/builds/{id}/complete`      | `{ leaseToken, outcome, descriptor?, report: { digest, size } }` → `204`; `409` lost |
//!
//! Build run ids are UUIDv7 strings. The report is uploaded as a blob first and completion
//! references it; a descriptor file's digest is the sha256 of the exact uploaded bytes.
//!
//! Every request carries `Authorization: Bearer <platform credential>` (scope `build:lease`),
//! read from a file, and a fresh `x-trace-id`. The credential and lease tokens are never logged.
//!
//! **Loop.** One build at a time: lease (polling every [`LoopConfig::poll_interval`] when there is
//! no job; exponential backoff up to [`LoopConfig::max_backoff`] on errors), build on a blocking
//! thread while a heartbeat task renews the lease, upload every artifact file and the report as
//! content-addressed blobs, then complete. Uploads and completion are retried with backoff on
//! network errors, `429` and `5xx`. A `409` from a heartbeat or completion means the lease is lost:
//! the build is cancelled (its container killed) and nothing is completed. A build that failed
//! because of the environment (Docker, the image) is not completed either, so the lease expires
//! and the control plane can retry it.
//!
//! **Shutdown.** The first SIGINT/SIGTERM stops leasing and lets the current build finish and
//! complete; a second one cancels it (its lease then expires) and exits.
//!
//! **Transport.** `http://` only to a loopback host (or with `allow_plain_http`, for a private
//! network in development); `https://` uses rustls with aws-lc-rs, TLS 1.3 only and the
//! X25519MLKEM768 group (ADR-0010), trusting the system roots or a given CA file.

use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Duration;

use adaptive_protocol::{Document, Limits, check_limits, parse_strict};
use http_body_util::{BodyExt as _, Full, Limited};
use hyper::body::Bytes;
use hyper::{Method, Request, header};
use hyper_util::rt::TokioIo;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use tokio::sync::watch;
use tracing::{info, warn};

use crate::diag::Diagnostic;
use crate::pipeline::{self, BuildInput, BuildResult, Builder};
use crate::report::{BlobRef, Outcome};
use crate::source::SourceBundle;

/// API prefix of the build-worker endpoints.
const API_PREFIX: &str = "/api/v1/build-worker";
/// Header that carries the lease token on blob uploads (the body is the blob).
pub const LEASE_TOKEN_HEADER: &str = "x-adaptive-lease-token";
/// Largest response body (a lease carries the source bundle and the contract).
const MAX_RESPONSE_BYTES: usize = 8 * 1024 * 1024;
/// Longest credential.
const MAX_CREDENTIAL_BYTES: usize = 4096;

/// Where and how to reach the control plane.
#[derive(Debug, Clone)]
pub struct LoopConfig {
    endpoint: Endpoint,
    credential: Credential,
    /// This worker's id (sent with every lease request).
    pub worker_id: String,
    /// Pause between lease requests when there is no job.
    pub poll_interval: Duration,
    /// Pause between heartbeats.
    pub heartbeat_interval: Duration,
    /// Longest backoff after errors.
    pub max_backoff: Duration,
    /// Timeout of one HTTP exchange.
    pub request_timeout: Duration,
    /// Attempts for blob uploads and completion.
    pub max_attempts: u32,
    /// PEM CA bundle to trust for `https` instead of the system roots.
    pub ca_file: Option<PathBuf>,
}

/// The bearer credential (never printed).
#[derive(Clone)]
struct Credential(String);

impl std::fmt::Debug for Credential {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("Credential(<redacted>)")
    }
}

/// A parsed control-plane URL.
#[derive(Debug, Clone, PartialEq, Eq)]
struct Endpoint {
    tls: bool,
    host: String,
    port: u16,
    /// Path prefix without a trailing slash (`""` for none).
    prefix: String,
}

impl LoopConfig {
    /// Parses the URL and reads the credential file. Plain `http` is refused unless the host is
    /// loopback or `allow_plain_http` is set (a private network in development only).
    ///
    /// # Errors
    ///
    /// A malformed URL, plain `http` to a non-loopback host, or an unreadable or empty
    /// credential file.
    pub fn new(
        url: &str,
        credential_file: &Path,
        worker_id: String,
        allow_plain_http: bool,
    ) -> Result<Self, String> {
        let endpoint = parse_url(url)?;
        if !endpoint.tls && !is_loopback(&endpoint.host) && !allow_plain_http {
            return Err(format!(
                "plain http is only allowed to a loopback host, got `{}` (use https)",
                endpoint.host
            ));
        }
        let credential = read_credential(credential_file)?;
        if worker_id.is_empty() || worker_id.len() > 128 || !worker_id.bytes().all(is_token_byte) {
            return Err("the worker id must be 1-128 printable ASCII characters".into());
        }
        Ok(Self {
            endpoint,
            credential: Credential(credential),
            worker_id,
            poll_interval: Duration::from_secs(2),
            heartbeat_interval: Duration::from_secs(10),
            max_backoff: Duration::from_secs(30),
            request_timeout: Duration::from_secs(30),
            max_attempts: 5,
            ca_file: None,
        })
    }
}

fn read_credential(path: &Path) -> Result<String, String> {
    let bytes = std::fs::read(path).map_err(|e| format!("credential file: {}", e.kind()))?;
    if bytes.len() > MAX_CREDENTIAL_BYTES {
        return Err("credential file is too large".into());
    }
    let text = String::from_utf8(bytes).map_err(|_| "credential file is not UTF-8".to_owned())?;
    let credential = text.trim();
    if credential.is_empty() || !credential.bytes().all(is_token_byte) {
        return Err("credential file must hold one printable ASCII token".into());
    }
    Ok(credential.to_owned())
}

fn is_token_byte(b: u8) -> bool {
    b.is_ascii_graphic()
}

fn parse_url(url: &str) -> Result<Endpoint, String> {
    let bad = || format!("control-plane URL `{url}` must be http(s)://host[:port][/prefix]");
    let (tls, rest) = if let Some(rest) = url.strip_prefix("https://") {
        (true, rest)
    } else if let Some(rest) = url.strip_prefix("http://") {
        (false, rest)
    } else {
        return Err(bad());
    };
    if rest.contains(['?', '#', '@', ' ', '\\']) {
        return Err(bad());
    }
    let (authority, prefix) = rest.split_once('/').map_or((rest, ""), |(a, p)| (a, p));
    let (host, port) = match authority.rsplit_once(':') {
        Some((host, port)) if !host.ends_with(']') || host.starts_with('[') => {
            (host, port.parse::<u16>().map_err(|_| bad())?)
        }
        _ => (authority, if tls { 443 } else { 80 }),
    };
    let host = host.trim_start_matches('[').trim_end_matches(']');
    if host.is_empty()
        || !host
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"-.:".contains(&b))
    {
        return Err(bad());
    }
    let prefix = prefix.trim_end_matches('/');
    if !prefix
        .bytes()
        .all(|b| b.is_ascii_alphanumeric() || b"-._/".contains(&b))
    {
        return Err(bad());
    }
    Ok(Endpoint {
        tls,
        host: host.to_ascii_lowercase(),
        port,
        prefix: if prefix.is_empty() {
            String::new()
        } else {
            format!("/{prefix}")
        },
    })
}

fn is_loopback(host: &str) -> bool {
    host == "localhost"
        || host
            .parse::<std::net::IpAddr>()
            .is_ok_and(|ip| ip.is_loopback())
}

/// A leased job, as the control plane sends it.
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Lease {
    /// The build run.
    pub build_run_id: String,
    /// Opaque token proving the lease.
    pub lease_token: String,
    /// When the lease ends unless renewed (RFC 3339).
    pub lease_expires_at: String,
    /// Attempt number (1-based).
    pub attempt: u32,
    /// Feature id.
    pub feature: String,
    /// App slug.
    pub app: String,
    /// The source bundle document.
    pub source: Value,
    /// The contract bundle document.
    pub contract: Value,
}

/// What a [`Runner`] builds.
#[derive(Debug)]
pub struct Job {
    /// The build run.
    pub build_run_id: String,
    /// App slug.
    pub app: String,
    /// The decoded source bundle, or why it was refused.
    pub source: Result<SourceBundle, Diagnostic>,
    /// The contract bundle document.
    pub contract: Vec<u8>,
}

/// Runs one build. Implemented by [`Builder`]; tests substitute their own.
pub trait Runner: Send + Sync + 'static {
    /// Builds `job`; must stop early (and report a retryable failure) once `cancel` is set.
    fn run(&self, job: &Job, cancel: &AtomicBool) -> BuildResult;
}

impl Runner for Builder {
    fn run(&self, job: &Job, cancel: &AtomicBool) -> BuildResult {
        match &job.source {
            Ok(source) => self.build(&BuildInput {
                source,
                contract: &job.contract,
                app: Some(&job.app),
                build_run_id: &job.build_run_id,
                cancel: Some(cancel),
            }),
            Err(diagnostic) => pipeline::rejected(vec![diagnostic.clone()]),
        }
    }
}

impl Job {
    /// The job of `lease`. The source is decoded here; a source for another feature is refused.
    #[must_use]
    pub fn from_lease(lease: &Lease) -> Self {
        let source = SourceBundle::from_value(lease.source.clone()).and_then(|source| {
            if source.feature() == lease.feature {
                Ok(source)
            } else {
                Err(Diagnostic::error(
                    "source.invalid",
                    "the source bundle is for another feature than the build",
                ))
            }
        });
        Self {
            build_run_id: lease.build_run_id.clone(),
            app: lease.app.clone(),
            source,
            contract: serde_json::to_vec(&lease.contract).unwrap_or_default(),
        }
    }
}

/// An HTTP failure.
#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
pub enum ClientError {
    /// No connection, TLS failure, broken exchange or timeout: worth retrying.
    #[error("transport: {0}")]
    Transport(String),
    /// The server answered with an unexpected status.
    #[error("status {0}")]
    Status(u16),
    /// The response is not what the API promises.
    #[error("invalid response: {0}")]
    Invalid(String),
}

impl ClientError {
    fn retryable(&self) -> bool {
        match self {
            Self::Transport(_) => true,
            Self::Status(status) => *status == 429 || *status >= 500,
            Self::Invalid(_) => false,
        }
    }
}

/// The control-plane HTTP client (one connection per request).
#[derive(Clone)]
pub struct Client {
    endpoint: Endpoint,
    credential: Credential,
    timeout: Duration,
    tls: Option<tokio_rustls::TlsConnector>,
}

impl std::fmt::Debug for Client {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Client")
            .field("endpoint", &self.endpoint)
            .field("tls", &self.tls.is_some())
            .finish_non_exhaustive()
    }
}

impl Client {
    /// A client for `config`.
    ///
    /// # Errors
    ///
    /// The TLS configuration cannot be built (CA file, provider).
    pub fn new(config: &LoopConfig) -> Result<Self, String> {
        let tls = if config.endpoint.tls {
            Some(tls_connector(config.ca_file.as_deref())?)
        } else {
            None
        };
        Ok(Self {
            endpoint: config.endpoint.clone(),
            credential: config.credential.clone(),
            timeout: config.request_timeout,
            tls,
        })
    }

    /// `POST /lease`.
    ///
    /// # Errors
    ///
    /// Transport errors, unexpected statuses, an invalid lease.
    pub async fn lease(&self, worker_id: &str) -> Result<Option<Lease>, ClientError> {
        let body = json!({ "workerId": worker_id });
        let (status, bytes) = self.post_json("/lease", &body).await?;
        match status {
            204 => Ok(None),
            200 => {
                let contract = Document::ContractBundle.limits();
                check_limits(
                    &bytes,
                    Limits {
                        max_bytes: MAX_RESPONSE_BYTES,
                        max_depth: contract.max_depth + 1,
                    },
                )
                .map_err(|e| ClientError::Invalid(e.to_string()))?;
                let value =
                    parse_strict(&bytes).map_err(|e| ClientError::Invalid(e.to_string()))?;
                let lease: Lease = serde_json::from_value(value)
                    .map_err(|e| ClientError::Invalid(format!("lease: {e}")))?;
                if !is_path_segment(&lease.build_run_id) {
                    return Err(ClientError::Invalid("buildRunId is not a safe id".into()));
                }
                if lease.lease_token.is_empty()
                    || lease.lease_token.len() > 512
                    || !lease.lease_token.bytes().all(is_token_byte)
                {
                    return Err(ClientError::Invalid("leaseToken is malformed".into()));
                }
                Ok(Some(lease))
            }
            other => Err(ClientError::Status(other)),
        }
    }

    /// `POST /builds/{id}/heartbeat`. `Ok(false)`: the lease is lost (`409`).
    ///
    /// # Errors
    ///
    /// Transport errors and other unexpected statuses.
    pub async fn heartbeat(&self, build: &str, token: &str) -> Result<bool, ClientError> {
        let (status, _) = self
            .post_json(
                &format!("/builds/{build}/heartbeat"),
                &json!({ "leaseToken": token }),
            )
            .await?;
        match status {
            200 | 204 => Ok(true),
            409 => Ok(false),
            other => Err(ClientError::Status(other)),
        }
    }

    /// `PUT /builds/{id}/blobs/{digest}`.
    ///
    /// # Errors
    ///
    /// Transport errors and unexpected statuses.
    pub async fn put_blob(
        &self,
        build: &str,
        token: &str,
        digest: &str,
        bytes: Bytes,
    ) -> Result<(), ClientError> {
        let (status, _) = self
            .send(
                Method::PUT,
                &format!("/builds/{build}/blobs/{digest}"),
                "application/octet-stream",
                Some(token),
                bytes,
            )
            .await?;
        match status {
            200 | 201 | 204 => Ok(()),
            other => Err(ClientError::Status(other)),
        }
    }

    /// `POST /builds/{id}/complete`. `Ok(false)`: the lease is lost (`409`).
    ///
    /// # Errors
    ///
    /// Transport errors and other unexpected statuses.
    pub async fn complete(&self, build: &str, body: &Completion) -> Result<bool, ClientError> {
        let body = serde_json::to_value(body).map_err(|e| ClientError::Invalid(e.to_string()))?;
        let (status, _) = self
            .post_json(&format!("/builds/{build}/complete"), &body)
            .await?;
        match status {
            200 | 204 => Ok(true),
            409 => Ok(false),
            other => Err(ClientError::Status(other)),
        }
    }

    async fn post_json(&self, path: &str, body: &Value) -> Result<(u16, Bytes), ClientError> {
        let bytes = serde_json::to_vec(body).map_err(|e| ClientError::Invalid(e.to_string()))?;
        self.send(
            Method::POST,
            path,
            "application/json",
            None,
            Bytes::from(bytes),
        )
        .await
    }

    async fn send(
        &self,
        method: Method,
        path: &str,
        content_type: &str,
        lease_token: Option<&str>,
        body: Bytes,
    ) -> Result<(u16, Bytes), ClientError> {
        let transport = |e: &dyn std::fmt::Display| ClientError::Transport(e.to_string());
        let endpoint = &self.endpoint;
        let default_port = if endpoint.tls { 443 } else { 80 };
        let host_header = if endpoint.port == default_port {
            endpoint.host.clone()
        } else if endpoint.host.contains(':') {
            format!("[{}]:{}", endpoint.host, endpoint.port)
        } else {
            format!("{}:{}", endpoint.host, endpoint.port)
        };
        let mut request = Request::builder();
        if let Some(token) = lease_token {
            request = request.header(LEASE_TOKEN_HEADER, token);
        }
        let request = request
            .method(method)
            .uri(format!("{}{API_PREFIX}{path}", endpoint.prefix))
            .header(header::HOST, host_header)
            .header(
                header::AUTHORIZATION,
                format!("Bearer {}", self.credential.0),
            )
            .header(header::CONTENT_TYPE, content_type)
            .header(
                header::USER_AGENT,
                concat!("adaptive-build-worker/", env!("CARGO_PKG_VERSION")),
            )
            .header("x-trace-id", trace_id())
            .body(Full::new(body))
            .map_err(|e| transport(&e))?;
        let exchange = async {
            let tcp = tokio::net::TcpStream::connect((endpoint.host.as_str(), endpoint.port))
                .await
                .map_err(|e| transport(&e))?;
            let _ignored = tcp.set_nodelay(true);
            match &self.tls {
                Some(tls) => {
                    let name = rustls::pki_types::ServerName::try_from(endpoint.host.clone())
                        .map_err(|e| transport(&e))?;
                    let stream = tls.connect(name, tcp).await.map_err(|e| transport(&e))?;
                    exchange(TokioIo::new(stream), request).await
                }
                None => exchange(TokioIo::new(tcp), request).await,
            }
        };
        tokio::time::timeout(self.timeout, exchange)
            .await
            .map_err(|_| ClientError::Transport("timed out".into()))?
    }
}

async fn exchange<T>(io: T, request: Request<Full<Bytes>>) -> Result<(u16, Bytes), ClientError>
where
    T: hyper::rt::Read + hyper::rt::Write + Unpin + Send + 'static,
{
    let transport = |e: &dyn std::fmt::Display| ClientError::Transport(e.to_string());
    let (mut sender, connection) = hyper::client::conn::http1::handshake(io)
        .await
        .map_err(|e| transport(&e))?;
    let driver = tokio::spawn(async move {
        let _ignored = connection.await;
    });
    let result = async {
        let response = sender
            .send_request(request)
            .await
            .map_err(|e| transport(&e))?;
        let status = response.status().as_u16();
        let body = Limited::new(response.into_body(), MAX_RESPONSE_BYTES)
            .collect()
            .await
            .map_err(|e| ClientError::Transport(format!("response body: {e}")))?
            .to_bytes();
        Ok((status, body))
    }
    .await;
    driver.abort();
    result
}

/// rustls with aws-lc-rs: TLS 1.3 cipher suites only, X25519MLKEM768 only (ADR-0010).
fn tls_connector(ca_file: Option<&Path>) -> Result<tokio_rustls::TlsConnector, String> {
    use rustls::SupportedCipherSuite;
    use rustls::crypto::aws_lc_rs;
    use rustls::pki_types::CertificateDer;
    use rustls::pki_types::pem::PemObject as _;

    let mut provider = aws_lc_rs::default_provider();
    provider
        .cipher_suites
        .retain(|suite| matches!(suite, SupportedCipherSuite::Tls13(_)));
    provider.kx_groups = vec![aws_lc_rs::kx_group::X25519MLKEM768];
    let mut roots = rustls::RootCertStore::empty();
    match ca_file {
        Some(path) => {
            for cert in CertificateDer::pem_file_iter(path).map_err(|e| format!("CA file: {e}"))? {
                let cert = cert.map_err(|e| format!("CA file: {e}"))?;
                roots.add(cert).map_err(|e| format!("CA file: {e}"))?;
            }
        }
        None => {
            for cert in rustls_native_certs::load_native_certs().certs {
                let _ignored = roots.add(cert);
            }
        }
    }
    let config = rustls::ClientConfig::builder_with_provider(Arc::new(provider))
        .with_protocol_versions(&[&rustls::version::TLS13])
        .map_err(|e| format!("TLS: {e}"))?
        .with_root_certificates(roots)
        .with_no_client_auth();
    Ok(tokio_rustls::TlsConnector::from(Arc::new(config)))
}

/// A random W3C trace id.
fn trace_id() -> String {
    crate::sandbox::random_hex(16).unwrap_or_else(|_| "0".repeat(31) + "1")
}

/// Ids that may appear as one URL path segment.
fn is_path_segment(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= 64
        && id.starts_with(|c: char| c.is_ascii_alphanumeric())
        && id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
}

/// The `complete` body.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Completion {
    /// The lease token.
    pub lease_token: String,
    /// `succeeded` or `failed`.
    pub outcome: Outcome,
    /// The unsigned artifact descriptor (successful builds only).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub descriptor: Option<Value>,
    /// The build report blob, uploaded before completing.
    pub report: BlobRef,
}

/// Shutdown requests: stop leasing, then also cancel the running build.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
pub enum Shutdown {
    /// Keep going.
    Running,
    /// Finish the current build, then stop.
    Drain,
    /// Cancel the current build and stop.
    Now,
}

/// What happened to one leased build.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Processed {
    /// Completed with this outcome.
    Completed(Outcome),
    /// The lease was lost; nothing was completed.
    LeaseLost,
    /// Cancelled by shutdown; nothing was completed.
    Cancelled,
    /// The build environment failed; left for the lease to expire.
    Abandoned,
    /// Uploading or completing failed after every retry.
    Failed(String),
}

/// The lease loop. Returns when `shutdown` leaves [`Shutdown::Running`] and no build is running
/// (or the current one was cancelled). `on_processed` sees every leased build's fate (tests).
pub async fn run_loop<R: Runner>(
    runner: Arc<R>,
    client: Client,
    config: LoopConfig,
    mut shutdown: watch::Receiver<Shutdown>,
    on_processed: impl Fn(&str, &Processed) + Send + Sync,
) {
    let mut backoff = Backoff::new(config.max_backoff);
    loop {
        if *shutdown.borrow() != Shutdown::Running {
            return;
        }
        let leased = tokio::select! {
            leased = client.lease(&config.worker_id) => leased,
            _ = shutdown.changed() => continue,
        };
        let pause = match leased {
            Ok(Some(lease)) => {
                backoff.reset();
                let id = lease.build_run_id.clone();
                info!(build_run_id = %id, attempt = lease.attempt, feature = %lease.feature, "leased a build");
                let processed =
                    Box::pin(process(&runner, &client, &config, lease, shutdown.clone())).await;
                info!(build_run_id = %id, result = ?processed, "build processed");
                on_processed(&id, &processed);
                Duration::ZERO
            }
            Ok(None) => {
                backoff.reset();
                config.poll_interval
            }
            Err(error) => {
                let pause = backoff.next();
                warn!(%error, retry_in_ms = pause.as_millis(), "lease request failed");
                pause
            }
        };
        if !pause.is_zero() {
            tokio::select! {
                () = tokio::time::sleep(pause) => {}
                _ = shutdown.changed() => {}
            }
        }
    }
}

/// Builds one leased job, heartbeating meanwhile, then uploads and completes.
async fn process<R: Runner>(
    runner: &Arc<R>,
    client: &Client,
    config: &LoopConfig,
    lease: Lease,
    mut shutdown: watch::Receiver<Shutdown>,
) -> Processed {
    let id = lease.build_run_id.clone();
    let token = lease.lease_token.clone();
    let cancel = Arc::new(AtomicBool::new(false));
    let lost = Arc::new(AtomicBool::new(false));

    // Heartbeats until stopped; a 409 marks the lease lost and cancels the build.
    let (stop_heartbeat, mut stopped) = watch::channel(false);
    let heartbeat = {
        let (client, id, token) = (client.clone(), id.clone(), token.clone());
        let (cancel, lost) = (Arc::clone(&cancel), Arc::clone(&lost));
        let interval = config.heartbeat_interval;
        tokio::spawn(async move {
            loop {
                tokio::select! {
                    () = tokio::time::sleep(interval) => {}
                    _ = stopped.changed() => return,
                }
                match client.heartbeat(&id, &token).await {
                    Ok(true) => {}
                    Ok(false) => {
                        warn!(build_run_id = %id, "lease lost; cancelling the build");
                        lost.store(true, Ordering::SeqCst);
                        cancel.store(true, Ordering::SeqCst);
                        return;
                    }
                    Err(error) => warn!(build_run_id = %id, %error, "heartbeat failed"),
                }
            }
        })
    };

    let job = Job::from_lease(&lease);
    let build = {
        let (runner, cancel) = (Arc::clone(runner), Arc::clone(&cancel));
        tokio::task::spawn_blocking(move || runner.run(&job, &cancel))
    };
    tokio::pin!(build);
    let result = loop {
        tokio::select! {
            result = &mut build => break result,
            changed = shutdown.changed() => {
                if changed.is_err() || *shutdown.borrow() == Shutdown::Now {
                    cancel.store(true, Ordering::SeqCst);
                }
            }
        }
    };
    let finish = |processed: Processed| {
        let _ignored = stop_heartbeat.send(true);
        processed
    };
    let Ok(result) = result else {
        heartbeat.abort();
        return finish(Processed::Failed("the build task panicked".into()));
    };
    if lost.load(Ordering::SeqCst) {
        return finish(Processed::LeaseLost);
    }
    if cancel.load(Ordering::SeqCst) {
        return finish(Processed::Cancelled);
    }
    if result.retryable {
        return finish(Processed::Abandoned);
    }

    // Blobs first (the server checks the descriptor's blobs at completion), then complete.
    let mut blobs: Vec<(String, Bytes)> = vec![(
        adaptive_protocol::digest_bytes(&result.report_json)
            .as_str()
            .to_owned(),
        Bytes::from(result.report_json.clone()),
    )];
    if let Some(artifact) = &result.artifact {
        for bytes in artifact.files.values() {
            blobs.push((
                adaptive_protocol::digest_bytes(bytes).as_str().to_owned(),
                Bytes::from(bytes.clone()),
            ));
        }
    }
    blobs.sort_by(|a, b| a.0.cmp(&b.0));
    blobs.dedup_by(|a, b| a.0 == b.0);
    for (digest, bytes) in blobs {
        let uploaded = retry(config, || {
            client.put_blob(&id, &token, &digest, bytes.clone())
        })
        .await;
        if let Err(error) = uploaded {
            return finish(Processed::Failed(format!(
                "uploading blob {digest}: {error}"
            )));
        }
    }
    let completion = Completion {
        lease_token: token,
        outcome: result.report.outcome,
        descriptor: result
            .artifact
            .as_ref()
            .and_then(|artifact| serde_json::to_value(&artifact.descriptor).ok()),
        report: BlobRef::of(&result.report_json),
    };
    match retry(config, || client.complete(&id, &completion)).await {
        Ok(true) => finish(Processed::Completed(result.report.outcome)),
        Ok(false) => finish(Processed::LeaseLost),
        Err(error) => finish(Processed::Failed(format!("completing: {error}"))),
    }
}

/// Retries `op` on retryable errors with exponential backoff, at most `max_attempts` times.
async fn retry<T, F, Fut>(config: &LoopConfig, mut op: F) -> Result<T, ClientError>
where
    F: FnMut() -> Fut,
    Fut: Future<Output = Result<T, ClientError>>,
{
    let mut backoff = Backoff::new(config.max_backoff);
    let mut attempt = 1;
    loop {
        match op().await {
            Err(error) if error.retryable() && attempt < config.max_attempts => {
                let pause = backoff.next();
                warn!(%error, attempt, retry_in_ms = pause.as_millis(), "control-plane request failed; retrying");
                tokio::time::sleep(pause).await;
                attempt += 1;
            }
            other => return other,
        }
    }
}

/// Exponential backoff from 250 ms, doubling up to a cap, with ±25 % jitter.
#[derive(Debug)]
struct Backoff {
    next: Duration,
    max: Duration,
}

impl Backoff {
    const START: Duration = Duration::from_millis(250);

    fn new(max: Duration) -> Self {
        Self {
            next: Self::START,
            max,
        }
    }

    fn reset(&mut self) {
        self.next = Self::START;
    }

    fn next(&mut self) -> Duration {
        let base = self.next.min(self.max);
        self.next = (self.next * 2).min(self.max);
        let jitter = crate::sandbox::random_hex(1)
            .ok()
            .and_then(|hex| u8::from_str_radix(&hex, 16).ok())
            .unwrap_or(128);
        // 0.75 .. 1.25 of the base.
        base.mul_f64(0.75 + f64::from(jitter) / 510.0)
    }
}

/// Structured logs on stderr (`ADAPTIVE_BUILD_WORKER_LOG`, default `info`).
pub fn init_logging() {
    let level = match std::env::var("ADAPTIVE_BUILD_WORKER_LOG").as_deref() {
        Ok("error") => tracing::Level::ERROR,
        Ok("warn") => tracing::Level::WARN,
        Ok("debug") => tracing::Level::DEBUG,
        Ok("trace") => tracing::Level::TRACE,
        _ => tracing::Level::INFO,
    };
    let _ignored = tracing_subscriber::fmt()
        .with_max_level(level)
        .with_writer(std::io::stderr)
        .try_init();
}

/// Runs the lease loop until SIGINT/SIGTERM (first: drain, second: cancel the running build).
///
/// # Errors
///
/// The async runtime, the signal handlers or the HTTP client cannot be set up.
pub fn run_until_signalled(builder: Builder, config: LoopConfig) -> Result<(), String> {
    let runtime = tokio::runtime::Builder::new_multi_thread()
        .enable_all()
        .build()
        .map_err(|e| format!("async runtime: {e}"))?;
    runtime.block_on(async move {
        let client = Client::new(&config)?;
        let (shutdown, receiver) = watch::channel(Shutdown::Running);
        let signals = tokio::spawn(async move {
            let mut level = Shutdown::Running;
            loop {
                if wait_for_signal().await.is_err() {
                    return;
                }
                level = if level == Shutdown::Running {
                    info!("shutting down after the current build (signal again to cancel it)");
                    Shutdown::Drain
                } else {
                    info!("cancelling the current build");
                    Shutdown::Now
                };
                if shutdown.send(level).is_err() || level == Shutdown::Now {
                    return;
                }
            }
        });
        info!(worker_id = %config.worker_id, "build worker started");
        run_loop(Arc::new(builder), client, config, receiver, |_, _| {}).await;
        signals.abort();
        info!("build worker stopped");
        Ok(())
    })
}

#[cfg(unix)]
async fn wait_for_signal() -> std::io::Result<()> {
    use tokio::signal::unix::{SignalKind, signal};
    let mut terminate = signal(SignalKind::terminate())?;
    tokio::select! {
        result = tokio::signal::ctrl_c() => result,
        _ = terminate.recv() => Ok(()),
    }
}

#[cfg(not(unix))]
async fn wait_for_signal() -> std::io::Result<()> {
    tokio::signal::ctrl_c().await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn urls_parse_strictly() {
        let endpoint = parse_url("https://cp.example.com/base/").unwrap();
        assert_eq!(
            endpoint,
            Endpoint {
                tls: true,
                host: "cp.example.com".into(),
                port: 443,
                prefix: "/base".into()
            }
        );
        let endpoint = parse_url("http://127.0.0.1:8080").unwrap();
        assert_eq!((endpoint.port, endpoint.prefix.as_str()), (8080, ""));
        for bad in [
            "ftp://x",
            "http://",
            "http://a:b",
            "http://user@host",
            "http://h/?q",
            "http://h:99999",
            "http://h/a b",
        ] {
            assert!(parse_url(bad).is_err(), "{bad}");
        }
        assert!(is_loopback("127.0.0.1") && is_loopback("::1") && is_loopback("localhost"));
        assert!(!is_loopback("example.com"));
    }

    #[test]
    fn ids_and_backoff() {
        assert!(is_path_segment("01HZX3"));
        assert!(!is_path_segment("../x") && !is_path_segment("a/b") && !is_path_segment(""));
        let mut backoff = Backoff::new(Duration::from_secs(1));
        let pauses: Vec<_> = (0..6).map(|_| backoff.next()).collect();
        assert!(pauses[0] >= Duration::from_millis(187) && pauses[0] <= Duration::from_millis(313));
        assert!(pauses[5] <= Duration::from_millis(1250));
    }
}
