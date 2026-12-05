//! The control-plane client and the lease loop: the build-worker API of `protocol/README.md`
//! (Control-plane API bodies), with the protocol's canonical bodies.
//!
//! | Request                                               | Body → response                                                                  |
//! | ----------------------------------------------------- | -------------------------------------------------------------------------------- |
//! | `POST /api/v1/build-worker/lease`                     | `build-lease-request` → `200` `build-lease` ([`Lease`]) or `204` (no job)        |
//! | `POST /api/v1/build-worker/builds/{id}/heartbeat`     | `build-heartbeat-request` → `build-heartbeat-response`; `409` when the lease is lost |
//! | `PUT /api/v1/build-worker/builds/{id}/blobs/{digest}` | the bytes, lease token in `x-eachform-lease-token` → `204`                       |
//! | `POST /api/v1/build-worker/builds/{id}/complete`      | `build-complete-request` ([`Completion`]) → `204`; `409` lost                    |
//!
//! A lease is decoded through the protocol's four stages, so its build run id is a UUIDv7, its
//! token well-formed and its source bundle and contract valid documents. The report is uploaded
//! as a blob first and completion references it; every blob reference is the sha256 and size
//! of the exact uploaded bytes.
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
//! complete for at most [`LoopConfig::drain_timeout`]; after that, or on a second signal, the
//! build is cancelled (its containers killed; its lease then expires) and the worker exits.
//!
//! **Transport.** `http://` only to a loopback host (or with `allow_plain_http`, for a private
//! network in development); `https://` uses rustls with aws-lc-rs, TLS 1.3 only and the
//! X25519MLKEM768 group (ADR-0010), trusting the system roots or a given CA file.

mod client;
mod lease_loop;

pub use client::*;
pub use lease_loop::*;

use std::path::{Path, PathBuf};
use std::sync::atomic::AtomicBool;
use std::time::Duration;

use eachform_protocol::BuildLease;

use crate::diag::Diagnostic;
use crate::evidence::Suite;
use crate::pipeline::{self, BuildInput, BuildResult, Builder};
use crate::source::SourceBundle;

/// API prefix of the build-worker endpoints.
const API_PREFIX: &str = "/api/v1/build-worker";
/// Header that carries the lease token on blob uploads (the body is the blob).
pub const LEASE_TOKEN_HEADER: &str = "x-eachform-lease-token";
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
    /// After the first SIGINT/SIGTERM, how long the current build may still run before it is
    /// cancelled (its containers killed). Orchestrators send SIGKILL after their stop grace
    /// period; keep this below it.
    pub drain_timeout: Duration,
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
            drain_timeout: DEFAULT_DRAIN_TIMEOUT,
        })
    }
}

fn read_credential(path: &Path) -> Result<String, String> {
    use std::io::Read as _;
    let mut bytes = Vec::new();
    std::fs::File::open(path)
        .and_then(|file| {
            file.take(MAX_CREDENTIAL_BYTES as u64 + 1)
                .read_to_end(&mut bytes)
        })
        .map_err(|e| format!("credential file: {}", e.kind()))?;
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

/// A leased job, as the control plane sends it (`build-lease`).
pub type Lease = BuildLease;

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
    /// The provider suites of the lease (ADR-0026).
    pub suites: Vec<Suite>,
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
                suites: &job.suites,
            }),
            Err(diagnostic) => pipeline::rejected(vec![diagnostic.clone()]),
        }
    }
}

impl Job {
    /// The job of `lease`. The source is decoded here; a source for another feature is refused.
    #[must_use]
    pub fn from_lease(lease: &Lease) -> Self {
        let source = serde_json::to_value(&lease.source)
            .map_err(|e| Diagnostic::error("source.invalid", e.to_string()))
            .and_then(SourceBundle::from_value)
            .and_then(|source| {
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
            suites: lease.suites.iter().map(Suite::from_lease).collect(),
        }
    }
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
    fn a_lease_carries_its_provider_suites_into_the_job() {
        let fixture =
            include_str!("../../../../protocol/fixtures/valid/build-lease/provider-suites.json");
        let lease: Lease = serde_json::from_str(fixture).unwrap();
        let job = Job::from_lease(&lease);
        assert_eq!(job.suites.len(), 1);
        assert_eq!(
            (job.suites[0].hook.as_str(), job.suites[0].revision),
            ("job.beforeComplete", 1)
        );
        let plain: Lease = serde_json::from_str(include_str!(
            "../../../../protocol/fixtures/valid/build-lease/first-attempt.json"
        ))
        .unwrap();
        assert!(Job::from_lease(&plain).suites.is_empty());
    }
}
