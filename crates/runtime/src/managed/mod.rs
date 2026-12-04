//! Managed mode: signed installation snapshots from the control plane (ADR-0008, spec §3, §10;
//! `docs/phase3/runtime-sync.md`).
//!
//! [`Syncer::start`] opens the cache directory ([`store`]), restores the persisted active (or,
//! if that fails verification, previous) generation after re-verifying everything, and leaves
//! the runtime in state `unknown` when nothing valid is cached. [`Syncer::sync_once`] polls
//! `snapshots/latest` and applies the acceptance rules:
//!
//! 1. Both envelopes verify under the trust root at the clock's `now`, the snapshot is bound to
//!    this runtime's environment id, its protocol is supported, its lease has not ended, and the
//!    index belongs to it ([`accept::verify_candidate`]).
//! 2. A generation lower than the active one, or than the highest ever activated, is a replay
//!    (`replay`). The same generation with the same snapshot digest is a no-op; with another
//!    digest it is refused (`generation_conflict`).
//! 3. Every artifact and blob is downloaded and verified ([`accept::fetch`]), then the complete
//!    generation is built and verified from the cache ([`accept::build`]).
//! 4. Activation is one swap ([`Runtime::activate`]); in-flight requests keep their generation.
//!    On any failure the last-known-good generation stays active and the refusal is reported in
//!    the next ack (`lastError`).
//!
//! The runtime keeps the active and previous generations and garbage-collects everything else.
//! [`Syncer::ack`] reports the state (`runtime-ack`); [`Syncer::run`] is the poll loop (jittered
//! interval, jittered exponential backoff while the control plane is unreachable, an ack after
//! each activation attempt that changed something and a heartbeat ack).

mod accept;
pub mod client;
mod generations;
mod poll;
pub mod store;

use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, PoisonError};
use std::time::Duration;

use eachform_protocol::signature::TrustRoot;
use tracing::{debug, error, info, warn};

pub use accept::Refusal;
use accept::verify_candidate;
pub use client::{Client, ClientError, ClientOptions, Latest};
pub use poll::{backoff, jitter};
use store::{Marker, Store};

use crate::api::Runtime;

/// Managed-mode settings.
#[derive(Debug, Clone)]
pub struct ManagedConfig {
    /// Control-plane base URL, `http(s)://host[:port][/prefix]`.
    pub control_plane: String,
    /// The environment this runtime serves (UUIDv7, lower case).
    pub environment_id: String,
    /// File holding the runtime credential (`runtime:sync`).
    pub credential_file: PathBuf,
    /// The `trust-root` file.
    pub trust_root: PathBuf,
    /// The cache directory.
    pub cache_dir: PathBuf,
    /// Pause between polls (jittered ±10 %).
    pub poll_interval: Duration,
    /// Pause between heartbeat acks.
    pub heartbeat_interval: Duration,
    /// Longest backoff while the control plane is unreachable.
    pub max_backoff: Duration,
    /// Timeout of one exchange.
    pub request_timeout: Duration,
    /// Timeout of one blob download.
    pub download_timeout: Duration,
    /// Allow `http://` to a non-loopback host (development only).
    pub allow_plain_http: bool,
    /// PEM CA bundle for `https` instead of the system roots.
    pub ca_file: Option<PathBuf>,
}

impl ManagedConfig {
    /// Defaults for everything but the required settings.
    #[must_use]
    pub fn new(
        control_plane: String,
        environment_id: String,
        credential_file: PathBuf,
        trust_root: PathBuf,
        cache_dir: PathBuf,
    ) -> Self {
        Self {
            control_plane,
            environment_id,
            credential_file,
            trust_root,
            cache_dir,
            poll_interval: Duration::from_secs(30),
            heartbeat_interval: Duration::from_secs(300),
            max_backoff: Duration::from_secs(300),
            request_timeout: Duration::from_secs(30),
            download_timeout: Duration::from_secs(300),
            allow_plain_http: false,
            ca_file: None,
        }
    }
}

/// What one poll did.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum SyncOutcome {
    /// `304`: the active snapshot is still the newest.
    NotModified,
    /// `404`: the environment has no snapshot yet.
    NoSnapshot,
    /// The newest snapshot is the active one (same generation and digest).
    NoOp,
    /// A new generation is active.
    Activated(u64),
    /// The snapshot was refused; last-known-good stays active.
    Refused(Refusal),
    /// The control plane could not be reached (nothing changed).
    Unreachable(String),
}

/// Why managed mode could not start.
#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
#[error("{0}")]
pub struct StartError(String);

/// What the ack reports, kept under one lock.
#[derive(Debug, Default)]
struct Status {
    active: Option<Marker>,
    previous: Option<u64>,
    highest: Option<Marker>,
    /// Envelope digest of the active snapshot (`If-None-Match`).
    active_etag: Option<String>,
    /// The last sync or restore failure, until a generation activates.
    last_error: Option<Refusal>,
}

/// The managed-mode sync client: restores, polls, verifies, activates and acknowledges.
#[derive(Debug, Clone)]
pub struct Syncer {
    inner: Arc<Inner>,
}

#[derive(Debug)]
struct Inner {
    runtime: Runtime,
    client: Client,
    store: Store,
    trust: TrustRoot,
    config: ManagedConfig,
    instance_id: String,
    status: Mutex<Status>,
    /// Serializes polls and activations.
    sync: tokio::sync::Mutex<()>,
}

impl Syncer {
    /// Opens the cache directory, reads the trust root and credential, and restores the
    /// persisted state onto `runtime` (a [`Runtime::start_managed`] runtime). Never contacts the
    /// control plane. Blocking work (re-verification, guard compiles) runs on a blocking thread.
    ///
    /// # Errors
    ///
    /// Invalid settings, an unusable or unsafe cache directory, an unreadable trust root or
    /// credential. A cached state that fails verification is not an error: the runtime stays
    /// `unknown` (or falls back to the previous generation) and reports it.
    pub async fn start(runtime: Runtime, config: ManagedConfig) -> Result<Self, StartError> {
        if !is_uuid_v7(&config.environment_id) {
            return Err(StartError(format!(
                "environment id `{}` is not a lower-case UUIDv7",
                config.environment_id
            )));
        }
        let trust = TrustRoot::read(&config.trust_root)
            .map_err(|e| StartError(format!("trust root {}: {e}", config.trust_root.display())))?;
        let client = Client::new(&ClientOptions {
            url: &config.control_plane,
            credential_file: &config.credential_file,
            allow_plain_http: config.allow_plain_http,
            ca_file: config.ca_file.as_deref(),
            timeout: config.request_timeout,
            download_timeout: config.download_timeout,
        })
        .map_err(StartError)?;
        let store = Store::open(&config.cache_dir).map_err(StartError)?;
        let instance_id = store
            .instance_id(|| format!("rt-{}", random_hex(16)))
            .map_err(StartError)?;
        // Attestations name this instance (ADR-0021).
        runtime.set_instance_id(&instance_id);
        let syncer = Self {
            inner: Arc::new(Inner {
                runtime,
                client,
                store,
                trust,
                config,
                instance_id,
                status: Mutex::new(Status::default()),
                sync: tokio::sync::Mutex::new(()),
            }),
        };
        syncer.restore().await;
        Ok(syncer)
    }

    /// The runtime this syncer activates generations on.
    #[must_use]
    pub fn runtime(&self) -> &Runtime {
        &self.inner.runtime
    }

    /// The persisted instance id.
    #[must_use]
    pub fn instance_id(&self) -> &str {
        &self.inner.instance_id
    }

    /// The cache directory.
    #[must_use]
    pub fn cache_dir(&self) -> &Path {
        self.inner.store.root()
    }

    fn status(&self) -> std::sync::MutexGuard<'_, Status> {
        self.inner
            .status
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
    }

    /// Polls `snapshots/latest` once and applies the acceptance rules (module docs).
    pub async fn sync_once(&self) -> SyncOutcome {
        let _sync = self.inner.sync.lock().await;
        let etag = self.status().active_etag.clone();
        let latest = match self.inner.client.latest(etag.as_deref()).await {
            Ok(latest) => latest,
            Err(error) => {
                warn!(%error, "control plane unreachable; last-known-good stays active");
                return SyncOutcome::Unreachable(error.to_string());
            }
        };
        let bytes = match latest {
            Latest::NotModified => return SyncOutcome::NotModified,
            Latest::None => {
                debug!("the environment has no snapshot yet");
                return SyncOutcome::NoSnapshot;
            }
            Latest::Body(bytes) => bytes,
        };
        match self.accept(bytes).await {
            Ok(outcome) => outcome,
            Err(refusal) => {
                error!(%refusal, generation = refusal.generation, "snapshot refused; last-known-good stays active");
                self.status().last_error = Some(refusal.clone());
                SyncOutcome::Refused(refusal)
            }
        }
    }

    async fn accept(&self, bytes: hyper::body::Bytes) -> Result<SyncOutcome, Refusal> {
        let now = self.inner.runtime.clock().now();
        let candidate = verify_candidate(
            bytes,
            &self.inner.trust,
            now,
            &self.inner.config.environment_id,
            false,
        )?;
        let generation = candidate.generation();
        let digest = candidate.digest().to_owned();
        let (active, highest) = {
            let status = self.status();
            (status.active.clone(), status.highest.clone())
        };
        if let Some(active) = &active {
            if generation < active.generation {
                return Err(Refusal::new(
                    "replay",
                    format!(
                        "generation {generation} is lower than the active generation {}",
                        active.generation
                    ),
                    Some(generation),
                ));
            }
            if generation == active.generation {
                if digest == active.snapshot {
                    self.status().active_etag =
                        Some(candidate.snapshot.envelope_digest.as_str().to_owned());
                    return Ok(SyncOutcome::NoOp);
                }
                return Err(conflict(generation));
            }
        }
        if let Some(highest) = &highest {
            if generation < highest.generation {
                return Err(Refusal::new(
                    "replay",
                    format!(
                        "generation {generation} is lower than generation {}, which was already activated",
                        highest.generation
                    ),
                    Some(generation),
                ));
            }
            if generation == highest.generation && digest != highest.snapshot {
                return Err(conflict(generation));
            }
        }
        accept::fetch(
            &self.inner.client,
            &self.inner.store,
            &candidate,
            &self.inner.trust,
            now,
        )
        .await?;
        // Build first, persist, then swap: a crash after persisting restores a generation that
        // fully verified.
        let inner = Arc::clone(&self.inner);
        let building = candidate.clone();
        let built = tokio::task::spawn_blocking(move || {
            accept::build(
                &inner.store,
                &building,
                &inner.trust,
                now,
                inner.runtime.engine(),
            )
        })
        .await
        .map_err(|_| {
            Refusal::new(
                "build_failed",
                "the verification task failed",
                Some(generation),
            )
        })??;
        let (active_state, references) = built;
        self.inner
            .store
            .put_sync_response(generation, &candidate.bytes)
            .map_err(|e| Refusal::new("cache_failed", e, Some(generation)))?;
        let previous = active.map(|active| active.generation);
        self.inner.runtime.activate(active_state);
        info!(generation, previous, snapshot = %digest, "installation snapshot activated");
        if let Err(refusal) = self.commit(&candidate, previous, references, true) {
            // Active in memory; the cache could not record it. Reported, not rolled back.
            warn!(%refusal, "activated generation could not be persisted");
            self.status().last_error = Some(refusal);
        }
        Ok(SyncOutcome::Activated(generation))
    }
}

fn conflict(generation: u64) -> Refusal {
    Refusal::new(
        "generation_conflict",
        format!("generation {generation} was already activated with a different snapshot"),
        Some(generation),
    )
}

/// `bytes` random bytes as lower-case hex (trace ids, instance ids, temporary file names). If
/// the OS has no randomness, a time- and counter-based value (never used for secrets).
pub(crate) fn random_hex(bytes: usize) -> String {
    use std::fmt::Write as _;
    use std::sync::atomic::{AtomicU64, Ordering};
    static COUNTER: AtomicU64 = AtomicU64::new(0);
    let mut buffer = vec![0_u8; bytes];
    if getrandom::fill(&mut buffer).is_err() {
        let nanos = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map_or(0, |since| since.as_nanos());
        let seed = format!(
            "{nanos}-{}-{}",
            std::process::id(),
            COUNTER.fetch_add(1, Ordering::Relaxed)
        );
        let digest = eachform_protocol::digest_bytes(seed.as_bytes());
        let hex = digest.as_str().trim_start_matches("sha256:");
        return hex.chars().cycle().take(bytes * 2).collect();
    }
    buffer
        .iter()
        .fold(String::with_capacity(bytes * 2), |mut out, b| {
            let _ = write!(out, "{b:02x}");
            out
        })
}

/// A lower-case hyphenated UUIDv7 (`common.schema.json#/$defs/uuid`).
fn is_uuid_v7(id: &str) -> bool {
    let bytes = id.as_bytes();
    bytes.len() == 36
        && bytes.iter().enumerate().all(|(index, b)| match index {
            8 | 13 | 18 | 23 => *b == b'-',
            14 => *b == b'7',
            19 => matches!(b, b'8' | b'9' | b'a' | b'b'),
            _ => matches!(b, b'0'..=b'9' | b'a'..=b'f'),
        })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ids() {
        assert!(is_uuid_v7("0193a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b"));
        assert!(!is_uuid_v7("0193a1b2-c3d4-4e5f-8a9b-0c1d2e3f4a5b"));
        assert!(!is_uuid_v7("0193A1B2-c3d4-7e5f-8a9b-0c1d2e3f4a5b"));
        let id = format!("rt-{}", random_hex(16));
        assert_eq!(id.len(), 35);
        assert!(store::is_instance_id(&id));
        assert_ne!(random_hex(16), random_hex(16));
    }
}
