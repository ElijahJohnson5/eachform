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
pub mod store;

use std::collections::BTreeSet;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, PoisonError};
use std::time::Duration;

use adaptive_protocol::signature::TrustRoot;
use adaptive_protocol::utc::format_utc_seconds;
use adaptive_protocol::{AckError, Document, RuntimeAck, RuntimeState};
use tokio::sync::watch;
use tracing::{debug, error, info, warn};

pub use accept::Refusal;
use accept::{Candidate, References, verify_candidate};
pub use client::{Client, ClientError, ClientOptions, Latest};
use store::{Marker, Pointers, Store};

use crate::api::{Runtime, Serving};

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

    /// Re-verifies the persisted active generation, then the previous one, and activates the
    /// first that passes. Expired leases restore as `expired`.
    async fn restore(&self) {
        let _sync = self.inner.sync.lock().await;
        let pointers = match self.inner.store.pointers() {
            Ok(pointers) => pointers,
            Err(message) => {
                warn!(%message, "cached state pointers unreadable; starting in state unknown");
                self.status().last_error = Some(Refusal::new("cache_invalid", message, None));
                return;
            }
        };
        self.status().highest.clone_from(&pointers.highest);
        let candidates = [pointers.active, pointers.previous];
        for (position, generation) in candidates.into_iter().enumerate() {
            let Some(generation) = generation else {
                continue;
            };
            match self.restore_generation(generation).await {
                Ok((candidate, references)) => {
                    let previous = if position == 0 {
                        pointers.previous
                    } else {
                        None
                    };
                    info!(
                        generation,
                        fallback = position > 0,
                        "restored the cached installation snapshot"
                    );
                    if let Err(refusal) =
                        self.commit(&candidate, previous, references, position == 0)
                    {
                        warn!(%refusal, "could not persist the restored state");
                    }
                    return;
                }
                Err(refusal) => {
                    error!(generation, %refusal, "cached snapshot refused on restore");
                    let mut status = self.status();
                    status.last_error = Some(Refusal::new(
                        refusal.code,
                        format!(
                            "restoring generation {generation} from the cache: {}",
                            refusal.message
                        ),
                        Some(generation),
                    ));
                }
            }
        }
        warn!("no valid cached snapshot: installation state unknown until a snapshot activates");
    }

    async fn restore_generation(
        &self,
        generation: u64,
    ) -> Result<(Candidate, References), Refusal> {
        let max = Document::RuntimeSyncResponse.limits().max_bytes;
        let bytes = self
            .inner
            .store
            .sync_response(generation, max)
            .map_err(|e| Refusal::new("cache_invalid", e, Some(generation)))?
            .ok_or_else(|| {
                Refusal::new(
                    "cache_invalid",
                    "the snapshot is not cached",
                    Some(generation),
                )
            })?;
        let now = self.inner.runtime.clock().now();
        let candidate = verify_candidate(
            bytes.into(),
            &self.inner.trust,
            now,
            &self.inner.config.environment_id,
            true,
        )?;
        if candidate.generation() != generation {
            return Err(Refusal::new(
                "cache_invalid",
                format!(
                    "the cached snapshot is generation {}",
                    candidate.generation()
                ),
                Some(generation),
            ));
        }
        let references = self.build_and_activate(candidate.clone(), now).await?;
        Ok((candidate, references))
    }

    /// Builds `candidate` on a blocking thread and activates it.
    async fn build_and_activate(
        &self,
        candidate: Candidate,
        now: i64,
    ) -> Result<References, Refusal> {
        let generation = candidate.generation();
        let inner = Arc::clone(&self.inner);
        let task = tokio::task::spawn_blocking(move || {
            accept::build(
                &inner.store,
                &candidate,
                &inner.trust,
                now,
                inner.runtime.engine(),
            )
        });
        let (active, references) = task.await.map_err(|_| {
            Refusal::new(
                "build_failed",
                "the verification task failed",
                Some(generation),
            )
        })??;
        self.inner.runtime.activate(active);
        Ok(references)
    }

    /// Records `candidate` as active (persisted pointers and status) and collects garbage.
    fn commit(
        &self,
        candidate: &Candidate,
        previous: Option<u64>,
        references: References,
        clear_error: bool,
    ) -> Result<(), Refusal> {
        let generation = candidate.generation();
        let marker = Marker {
            generation,
            snapshot: candidate.digest().to_owned(),
        };
        let mut status = self.status();
        let highest = match &status.highest {
            Some(highest) if highest.generation > generation => highest.clone(),
            _ => marker.clone(),
        };
        let pointers = Pointers {
            active: Some(generation),
            previous,
            highest: Some(highest.clone()),
        };
        status.active = Some(marker);
        status.previous = previous;
        status.highest = Some(highest);
        status.active_etag = Some(candidate.snapshot.envelope_digest.as_str().to_owned());
        if clear_error {
            status.last_error = None;
        }
        drop(status);
        let persisted = self.inner.store.set_pointers(&pointers);
        // Keep what the active and previous generations reference.
        let mut keep = references;
        let mut generations = BTreeSet::from([generation]);
        if let Some(previous) = previous {
            generations.insert(previous);
            self.references_of(previous, &mut keep);
        }
        self.inner
            .store
            .collect_garbage(&generations, &keep.artifacts, &keep.blobs);
        persisted.map_err(|e| Refusal::new("cache_failed", e, Some(generation)))
    }

    /// Adds what cached generation `generation` references to `references` (best effort; an
    /// unreadable generation keeps nothing extra).
    fn references_of(&self, generation: u64, references: &mut References) {
        let max = Document::RuntimeSyncResponse.limits().max_bytes;
        let Ok(Some(bytes)) = self.inner.store.sync_response(generation, max) else {
            return;
        };
        let Ok(response) =
            adaptive_protocol::decode::<adaptive_protocol::signature::RuntimeSyncResponse>(&bytes)
        else {
            return;
        };
        let Some(contract) = response
            .snapshot
            .payload
            .get("contract")
            .and_then(|contract| contract.get("digest"))
            .and_then(|digest| digest.as_str())
        else {
            return;
        };
        references.blobs.insert(contract.to_owned());
        let artifacts = response
            .snapshot
            .payload
            .get("artifacts")
            .and_then(|artifacts| artifacts.as_array())
            .cloned()
            .unwrap_or_default();
        let envelope_max = Document::SignedEnvelope.limits().max_bytes;
        for digest in artifacts.iter().filter_map(|digest| digest.as_str()) {
            references.artifacts.insert(digest.to_owned());
            let Ok(Some(bytes)) = self.inner.store.artifact(digest, envelope_max) else {
                continue;
            };
            let Ok(envelope) =
                adaptive_protocol::decode::<adaptive_protocol::signature::SignedEnvelope>(&bytes)
            else {
                continue;
            };
            if let Some(files) = envelope.payload.get("files").and_then(|f| f.as_object()) {
                for file in files.values() {
                    if let Some(digest) = file.get("digest").and_then(|d| d.as_str()) {
                        references.blobs.insert(digest.to_owned());
                    }
                }
            }
        }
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

    /// The ack body for the current state.
    #[must_use]
    pub fn ack_body(&self) -> RuntimeAck {
        let runtime = &self.inner.runtime;
        let now = runtime.clock().now();
        let serving = runtime.serving();
        let status = self.status();
        let kill_switch = runtime.kill_switch();
        let kill_switch_error = runtime.kill_switch_error();
        let last_error = status
            .last_error
            .as_ref()
            .map(|refusal| AckError {
                code: refusal.code.to_owned(),
                message: refusal.message.clone(),
                generation: refusal.generation,
            })
            .or_else(|| {
                kill_switch_error.map(|(code, message)| AckError {
                    code: code.to_owned(),
                    message: accept::protocol_message(&message),
                    generation: None,
                })
            });
        let active = match &serving {
            Serving::Active(_) | Serving::Expired(_) => status.active.clone(),
            Serving::Unknown => None,
        };
        let state = match (&serving, status.last_error.is_some()) {
            (Serving::Expired(_), _) => RuntimeState::Expired,
            (_, true) => RuntimeState::Error,
            (Serving::Active(_), false) => RuntimeState::Active,
            (Serving::Unknown, false) => RuntimeState::Unknown,
        };
        let previous_generation = match (&active, status.previous) {
            (Some(active), Some(previous)) if previous < active.generation => Some(previous),
            _ => None,
        };
        RuntimeAck {
            protocol: 1,
            instance_id: self.inner.instance_id.clone(),
            runtime_version: env!("CARGO_PKG_VERSION").to_owned(),
            state,
            active_generation: active.as_ref().map(|active| active.generation),
            active_snapshot: active.map(|active| active.snapshot),
            previous_generation,
            last_error,
            kill_switch: kill_switch.status().cloned(),
            observed_at: format_utc_seconds(now).unwrap_or_else(|| "1970-01-01T00:00:00Z".into()),
        }
    }

    /// Sends one ack (`POST /api/v1/runtime/ack`).
    ///
    /// # Errors
    ///
    /// The control plane could not be reached or refused the ack.
    pub async fn ack(&self) -> Result<RuntimeAck, ClientError> {
        let body = self.ack_body();
        let bytes =
            serde_json::to_vec(&body).map_err(|e| ClientError::Transport(format!("ack: {e}")))?;
        self.inner.client.ack(bytes).await?;
        debug!(state = ?body.state, generation = body.active_generation, "ack sent");
        Ok(body)
    }

    /// Sends an ack in the background, retrying transport errors and 5xx up to three times.
    /// Never blocks the caller (or serving).
    pub fn spawn_ack(&self) {
        let syncer = self.clone();
        tokio::spawn(async move {
            for attempt in 0..3_u32 {
                match syncer.ack().await {
                    Ok(_) => return,
                    Err(ClientError::Status(status)) if status < 500 && status != 429 => {
                        warn!(status, "the control plane refused the ack");
                        return;
                    }
                    Err(error) => {
                        debug!(%error, attempt, "ack failed");
                        tokio::time::sleep(backoff(attempt + 1, Duration::from_secs(10))).await;
                    }
                }
            }
            warn!("ack not delivered; the next heartbeat retries");
        });
    }

    /// The poll loop: polls every `poll_interval` (jittered), backs off while the control plane
    /// is unreachable, and acks after every activation attempt that changed something, whenever
    /// the reported state changes (e.g. the lease ends: `active` → `expired`), as soon as the
    /// control plane is reachable again after an outage (acks sent meanwhile were lost, e.g. a
    /// kill-switch change made offline), and every `heartbeat_interval`, until `shutdown` turns
    /// true.
    pub async fn run(self, mut shutdown: watch::Receiver<bool>) {
        let config = &self.inner.config;
        let mut failures = 0_u32;
        let mut last_reported: Option<SyncOutcome> = None;
        let mut last_state: Option<RuntimeState> = None;
        let mut since_heartbeat = Duration::MAX;
        loop {
            let outcome = self.sync_once().await;
            let reconnected = failures > 0 && !matches!(outcome, SyncOutcome::Unreachable(_));
            let delay = if let SyncOutcome::Unreachable(_) = outcome {
                failures = failures.saturating_add(1);
                backoff(failures, config.max_backoff)
            } else {
                failures = 0;
                jitter(config.poll_interval)
            };
            let attempted = matches!(outcome, SyncOutcome::Activated(_) | SyncOutcome::Refused(_));
            let state = self.ack_body().state;
            let state_changed = last_state != Some(state);
            last_state = Some(state);
            if (attempted && last_reported.as_ref() != Some(&outcome))
                || reconnected
                || state_changed
                || since_heartbeat >= config.heartbeat_interval
            {
                self.spawn_ack();
                since_heartbeat = Duration::ZERO;
            }
            if attempted {
                last_reported = Some(outcome);
            }
            since_heartbeat = since_heartbeat.saturating_add(delay);
            tokio::select! {
                () = tokio::time::sleep(delay) => {}
                changed = shutdown.changed() => {
                    if changed.is_err() || *shutdown.borrow() {
                        return;
                    }
                }
            }
        }
    }
}

fn conflict(generation: u64) -> Refusal {
    Refusal::new(
        "generation_conflict",
        format!("generation {generation} was already activated with a different snapshot"),
        Some(generation),
    )
}

/// `base · 2^(attempt−1)` seconds (base 1 s), capped at `max`, then scaled by a random factor in
/// [0.5, 1.0) so many runtimes do not retry in step.
#[must_use]
pub fn backoff(attempt: u32, max: Duration) -> Duration {
    let exponential = Duration::from_secs(1).saturating_mul(
        1_u32
            .checked_shl(attempt.saturating_sub(1).min(20))
            .unwrap_or(u32::MAX),
    );
    let capped = exponential.min(max);
    capped.mul_f64(0.5 + random_unit() / 2.0)
}

/// `interval` scaled by a random factor in [0.9, 1.1).
#[must_use]
pub fn jitter(interval: Duration) -> Duration {
    interval.mul_f64(0.9 + random_unit() / 5.0)
}

/// A random number in [0, 1).
fn random_unit() -> f64 {
    let mut bytes = [0_u8; 4];
    if getrandom::fill(&mut bytes).is_err() {
        return 0.5;
    }
    f64::from(u32::from_le_bytes(bytes)) / (f64::from(u32::MAX) + 1.0)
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
        let digest = adaptive_protocol::digest_bytes(seed.as_bytes());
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
    fn backoff_grows_is_capped_and_jittered() {
        let max = Duration::from_secs(60);
        for attempt in 1..=40 {
            let delay = backoff(attempt, max);
            let cap = Duration::from_secs(1 << (attempt - 1).min(20)).min(max);
            assert!(delay >= cap / 2 && delay < cap, "{attempt}: {delay:?}");
        }
        let delay = jitter(Duration::from_secs(10));
        assert!(delay >= Duration::from_secs(9) && delay < Duration::from_secs(11));
    }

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
