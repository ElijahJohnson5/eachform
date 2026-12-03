//! The runtime's private HTTP API (`protocol/README.md`, "Runtime private API"). Bodies are the
//! protocol's documents: requests are decoded with [`adaptive_protocol::decode`], responses are
//! built from its types.
//!
//! | Route                     | Auth   | Success                       | Other statuses               |
//! | ------------------------- | ------ | ----------------------------- | ---------------------------- |
//! | `GET /v1/health`          | none   | 200 `runtime-health`          | 405, 421                     |
//! | `POST /v1/evaluate-guard` | signed | 200 `evaluation-outcome`      | 400, 401, 405, 503           |
//! | `POST /v1/resolve-slot`   | signed | 200 `slot-resolution`         | 400, 401, 405, 503           |
//! | anything else             | none   | —                             | 404                          |
//!
//! - **401** (empty body): any authentication failure ([`auth`]), checked in the canonical order
//!   headers (missing, repeated or malformed) → key → timestamp (±30 s inclusive, and not
//!   before the runtime started) → signature (constant time) → nonce (already used while its
//!   timestamp is acceptable; [`replay`]).
//! - **400**: a query string (the signed path never has one), a `content-encoding` header, a body
//!   larger than [`ApiOptions::max_body_bytes`] (checked against `content-length` before reading
//!   and while reading) or not read in time, or a body that does not decode as the route's
//!   document. For `resolve-slot` also: context for another app or environment, unknown slot or
//!   slot version, `slotContext` not matching the slot's schema.
//! - **503**: the installation state is unknown (configuration failed to reload; never mapped to
//!   "nothing installed"), or the replay cache partition of the request's key id or tenant is full
//!   of live nonces (fail closed).
//! - Evaluation failures are **200** `unavailable` outcomes: context for another app or
//!   environment, unknown hook or hook version, input not matching the hook's schema
//!   (`invalid_input`), sandbox failures, and an evaluation that could not be admitted within the
//!   hook budget (`timeout`).
//!
//! - **421** `host_not_allowed`: health requested with a `Host` that is not an IP literal,
//!   `localhost`, a single-label name or one of [`ApiOptions::allowed_hosts`] (DNS rebinding;
//!   `host`). `Host` is never used for routing, and signed routes ignore it.
//!
//! Error bodies other than 401 are `{"error": "<code>"}` and never echo request content.
//!
//! Every response to a request whose signature verified (200, the 400s and 503s after
//! verification) carries `x-adaptive-key-id` and `x-adaptive-response-signature`, a MAC over the
//! status and the exact body bytes sent, bound to that request (`protocol/README.md`, "Signed
//! responses"). 401s, the 400s before verification, 404, 405 and health never do.

mod admission;
pub mod auth;
mod handlers;
mod host;
pub mod replay;
mod server;

use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex, PoisonError, RwLock};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use tokio::sync::Semaphore;

use crate::installations::{ConfigError, Installations};
use crate::sandbox::{Limits, SandboxEngine};
pub use auth::{Keys, KeysError};
pub use host::parse_allowed_hosts;
pub use server::serve;

/// Default listen address: loopback only.
pub const DEFAULT_LISTEN: &str = "127.0.0.1:7171";

/// Transport and admission settings.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ApiOptions {
    /// Largest request body (both routes): the protocol's 64 KiB envelope limit.
    pub max_body_bytes: usize,
    /// Connections served at once. When full, the oldest unauthenticated connection is closed
    /// to make room; if there is none, further connections wait in the listen backlog.
    pub max_connections: usize,
    /// Connections that have not yet sent a request passing signature and nonce checks
    /// (WP-P1R finding 4; see `server`). Capped below `max_connections`. A new connection beyond
    /// it closes the oldest unauthenticated one, preferring one with no request in progress.
    pub max_unauthenticated_connections: usize,
    /// Requests served on one connection; the last response carries `Connection: close`.
    pub max_requests_per_connection: usize,
    /// Time a keep-alive connection may sit without a request in progress before it is closed.
    /// Unauthenticated connections are never kept alive.
    pub keep_alive_idle_timeout: Duration,
    /// Guard evaluations in flight at once (each holds one blocking thread while the sandbox's
    /// own admission queues and runs it). A request that cannot start within its hook budget is
    /// `unavailable` (`timeout`).
    pub max_inflight_evaluations: usize,
    /// Guard evaluations of one tenant (the decoded envelope's `appId` and `tenantId`) in flight
    /// or waiting for a global permit at once. A tenant's further requests wait on their own
    /// gate, holding nothing shared, so one tenant cannot hold every global permit (WP-P1R
    /// finding 3; see `admission`). Capped at `max_inflight_evaluations − 1` (at least 1), so
    /// there is always a permit another tenant can take.
    pub max_inflight_evaluations_per_tenant: usize,
    /// Time to receive a request's headers. hyper starts it when the connection is waiting for
    /// a request, so it also bounds idle keep-alive connections.
    pub header_read_timeout: Duration,
    /// Time to receive a request's body.
    pub body_read_timeout: Duration,
    /// Backstop for handling one request after its body is read.
    pub request_timeout: Duration,
    /// Unexpired nonces remembered for replay protection per key id and tenant (`replay`).
    /// When a tenant's partition is full its requests answer 503; other tenants are unaffected.
    pub replay_capacity: usize,
    /// Unexpired nonces remembered per key id across all tenants (the memory bound). At least
    /// `replay_capacity`.
    pub replay_capacity_per_key: usize,
    /// Accepted distance between a request's timestamp and the runtime's clock, inclusive. At
    /// most the protocol's 30 s (larger values are capped); smaller values make operators with
    /// disciplined clocks (NTP) reject delayed requests sooner and shorten nonce retention.
    pub max_clock_skew: Duration,
    /// Earliest request timestamp accepted, normally when the [`Runtime`] is created: requests
    /// stamped before it may already have been accepted by a previous process whose nonces are
    /// gone (WP-P1R finding 6). `None` = creation time. Tests set an earlier time to model a
    /// runtime that has been up for longer than the skew window.
    pub accept_timestamps_from: Option<SystemTime>,
    /// Sandbox budgets. `total_timeout` and `timeout` are further capped by each hook's contract
    /// `deadlineMs` when [`Self::contract_deadlines`] is set.
    pub limits: Limits,
    /// Cap the per-hook budget at the contract's `deadlineMs` (production: always). Tests on a
    /// loaded machine may turn it off to use [`Self::limits`] alone.
    pub contract_deadlines: bool,
    /// Host names, besides IP literals, `localhost`/`*.localhost` and single-label names, that
    /// unauthenticated requests (health) may carry in `Host`; others get 421 (WP-P1R finding 12,
    /// DNS rebinding; see `host`). Signed routes ignore `Host`. Lower case, no port.
    pub allowed_hosts: Vec<String>,
    /// Time in-flight requests get to finish after shutdown starts.
    pub shutdown_grace: Duration,
    /// Watchdog for [`Runtime::reload_with_timeout`]: a reload that has not finished by then
    /// makes the installation state unknown (fail closed) instead of leaving the previous
    /// generation reported as known while the reload hangs (WP-P1R finding 8).
    pub reload_timeout: Duration,
}

impl Default for ApiOptions {
    fn default() -> Self {
        Self {
            max_body_bytes: adaptive_protocol::Document::GuardEnvelope
                .limits()
                .max_bytes,
            max_connections: 256,
            max_unauthenticated_connections: 32,
            max_requests_per_connection: 1000,
            keep_alive_idle_timeout: Duration::from_secs(5),
            max_inflight_evaluations: 64,
            max_inflight_evaluations_per_tenant: 8,
            header_read_timeout: Duration::from_secs(5),
            body_read_timeout: Duration::from_secs(5),
            request_timeout: Duration::from_secs(10),
            replay_capacity: replay::DEFAULT_CAPACITY,
            replay_capacity_per_key: replay::DEFAULT_KEY_CAPACITY,
            max_clock_skew: Duration::from_millis(adaptive_protocol::signing::MAX_CLOCK_SKEW_MS),
            accept_timestamps_from: None,
            limits: Limits::default(),
            contract_deadlines: true,
            allowed_hosts: Vec::new(),
            shutdown_grace: Duration::from_secs(10),
            reload_timeout: Duration::from_secs(60),
        }
    }
}

impl ApiOptions {
    /// [`Self::max_inflight_evaluations_per_tenant`] as enforced: at least 1, and below the
    /// global permit count whenever there is more than one permit.
    #[must_use]
    pub fn effective_per_tenant_evaluations(&self) -> usize {
        let global = self.max_inflight_evaluations.max(1);
        self.max_inflight_evaluations_per_tenant
            .clamp(1, global.saturating_sub(1).max(1))
    }
}

/// At most this many reloads run at once: one that hangs past its watchdog, and the next. Any
/// further reload fails (state unknown) until one of them finishes.
const MAX_RUNNING_RELOADS: usize = 2;

/// Reload bookkeeping, under one lock with the state change.
#[derive(Debug, Default)]
struct Reloads {
    /// The most recent reload attempt; an older attempt finishing late is discarded.
    latest: u64,
    /// The highest generation ever activated, and its content digest (spec §10: generations only
    /// move forward; a rollback is a new, higher generation).
    activated: Option<(u64, String)>,
}

/// Counts a reload as running until dropped (also if loading panics).
struct RunningReload(Runtime);

impl RunningReload {
    fn enter(runtime: Runtime) -> Self {
        runtime.inner.reloads_running.fetch_add(1, Ordering::AcqRel);
        Self(runtime)
    }
}

impl Drop for RunningReload {
    fn drop(&mut self) {
        self.0.inner.reloads_running.fetch_sub(1, Ordering::AcqRel);
    }
}

/// Installation state as the API sees it.
#[derive(Debug, Clone)]
enum State {
    /// Fully loaded and verified.
    Known(Arc<Installations>),
    /// Loading failed; guards answer 503 until a reload succeeds.
    Unknown,
}

/// The runtime service: keys, sandbox engine, installation state, replay cache. Cheap to clone.
#[derive(Debug, Clone)]
pub struct Runtime {
    inner: Arc<Inner>,
}

#[derive(Debug)]
struct Inner {
    options: ApiOptions,
    keys: Keys,
    engine: SandboxEngine,
    config_path: PathBuf,
    state: RwLock<State>,
    replay: Mutex<replay::ReplayCache>,
    freshness: replay::Freshness,
    reloads: Mutex<Reloads>,
    reloads_running: AtomicUsize,
    evaluations: Semaphore,
    tenant_evaluations: admission::TenantGates,
}

impl Runtime {
    /// Loads `config_path` (see [`Installations::load`]) and returns a runtime with a known
    /// installation state. Blocking: reads files and compiles guards.
    ///
    /// # Errors
    ///
    /// The configuration is invalid; the runtime must not start.
    pub fn start(
        config_path: &Path,
        keys: Keys,
        engine: SandboxEngine,
        options: ApiOptions,
    ) -> Result<Self, ConfigError> {
        // Before loading: requests stamped while the configuration loads cannot have reached a
        // previous process either.
        let started = SystemTime::now();
        let installations = Installations::load(config_path, &engine)?;
        Ok(Self::with_state(
            config_path,
            keys,
            engine,
            options,
            State::Known(Arc::new(installations)),
            started,
        ))
    }

    fn with_state(
        config_path: &Path,
        keys: Keys,
        engine: SandboxEngine,
        options: ApiOptions,
        state: State,
        started: SystemTime,
    ) -> Self {
        Self {
            inner: Arc::new(Inner {
                replay: Mutex::new(replay::ReplayCache::with_limits(
                    options.replay_capacity,
                    options.replay_capacity_per_key,
                )),
                freshness: replay::Freshness::new(
                    options.max_clock_skew,
                    unix_ms(options.accept_timestamps_from.unwrap_or(started)),
                ),
                evaluations: Semaphore::new(options.max_inflight_evaluations.max(1)),
                tenant_evaluations: admission::TenantGates::new(
                    options.effective_per_tenant_evaluations(),
                ),
                options,
                keys,
                engine,
                config_path: config_path.to_path_buf(),
                reloads: Mutex::new(Reloads {
                    latest: 0,
                    activated: match &state {
                        State::Known(installations) => Some((
                            installations.generation(),
                            installations.content_digest().to_owned(),
                        )),
                        State::Unknown => None,
                    },
                }),
                reloads_running: AtomicUsize::new(0),
                state: RwLock::new(state),
            }),
        }
    }

    /// Reloads the configuration file. On success the new generation becomes active for new
    /// requests (in-flight requests keep the one they pinned); on failure the state becomes
    /// **unknown** (guards answer 503) until a later reload succeeds. Blocking; the binary uses
    /// [`Self::reload_with_timeout`].
    ///
    /// A configuration whose generation is lower than the highest one activated so far, or
    /// equal to it with different content, is refused and the active state is kept (WP-P1R
    /// finding 13; spec §10: a rollback is a new, higher generation).
    ///
    /// # Errors
    ///
    /// The configuration is invalid, or its generation does not move forward.
    pub fn reload(&self) -> Result<u64, ConfigError> {
        let attempt = self.begin_reload();
        let loaded = Installations::load(&self.inner.config_path, &self.inner.engine);
        self.finish_reload(attempt, loaded)
    }

    /// [`Self::reload`] on a blocking thread, with a watchdog: if loading has not finished
    /// within `timeout` the state becomes **unknown** at once and the late result, whatever it
    /// is, is discarded (WP-P1R finding 8). While a hung load still runs, one more reload may
    /// start; beyond that, reloads fail until one finishes.
    ///
    /// # Errors
    ///
    /// As [`Self::reload`], or the reload timed out or could not start.
    pub async fn reload_with_timeout(&self, timeout: Duration) -> Result<u64, ConfigError> {
        let attempt = self.begin_reload();
        if self.inner.reloads_running.load(Ordering::Acquire) >= MAX_RUNNING_RELOADS {
            return self.fail_reload(
                attempt,
                ConfigError::new("earlier reloads are still running"),
            );
        }
        let running = RunningReload::enter(self.clone());
        let task = tokio::task::spawn_blocking(move || {
            let inner = &running.0.inner;
            Installations::load(&inner.config_path, &inner.engine)
        });
        match tokio::time::timeout(timeout, task).await {
            Ok(Ok(loaded)) => self.finish_reload(attempt, loaded),
            Ok(Err(_)) => self.fail_reload(attempt, ConfigError::new("the reload task failed")),
            Err(_) => self.fail_reload(
                attempt,
                ConfigError::new(format!(
                    "the reload did not finish within {} ms",
                    timeout.as_millis()
                )),
            ),
        }
    }

    fn begin_reload(&self) -> u64 {
        let mut reloads = self.lock_reloads();
        reloads.latest += 1;
        reloads.latest
    }

    /// Activates `loaded` if `attempt` is still the latest reload and its generation moves
    /// forward; makes the state unknown if loading failed.
    fn finish_reload(
        &self,
        attempt: u64,
        loaded: Result<Installations, ConfigError>,
    ) -> Result<u64, ConfigError> {
        let installations = match loaded {
            Ok(installations) => installations,
            Err(error) => return self.fail_reload(attempt, error),
        };
        let mut reloads = self.lock_reloads();
        if reloads.latest != attempt {
            tracing::warn!("a newer reload started; discarding this one");
            return Err(ConfigError::new("superseded by a newer reload"));
        }
        let generation = installations.generation();
        let digest = installations.content_digest();
        if let Some((active, active_digest)) = &reloads.activated {
            let refused = if generation < *active {
                Some(format!(
                    "generation {generation} is lower than generation {active}, which was already activated"
                ))
            } else if generation == *active && digest != active_digest {
                Some(format!(
                    "generation {generation} was already activated with different content; raise the generation"
                ))
            } else {
                None
            };
            if let Some(reason) = refused {
                tracing::error!(
                    generation,
                    activated = *active,
                    "installation reload refused: {reason}; the current state is kept"
                );
                return Err(ConfigError::new(reason));
            }
        }
        reloads.activated = Some((generation, digest.to_owned()));
        self.set_state(State::Known(Arc::new(installations)));
        tracing::info!(generation, "installations reloaded");
        Ok(generation)
    }

    /// Makes the state unknown, unless a newer reload has started since `attempt`.
    fn fail_reload(&self, attempt: u64, error: ConfigError) -> Result<u64, ConfigError> {
        let reloads = self.lock_reloads();
        if reloads.latest == attempt {
            self.set_state(State::Unknown);
            tracing::error!(%error, "installation reload failed; installation state is unknown");
        } else {
            tracing::warn!(%error, "a superseded installation reload failed");
        }
        Err(error)
    }

    fn lock_reloads(&self) -> std::sync::MutexGuard<'_, Reloads> {
        self.inner
            .reloads
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
    }

    /// The active installations, or `None` while the state is unknown.
    #[must_use]
    pub fn installations(&self) -> Option<Arc<Installations>> {
        match &*self
            .inner
            .state
            .read()
            .unwrap_or_else(PoisonError::into_inner)
        {
            State::Known(installations) => Some(Arc::clone(installations)),
            State::Unknown => None,
        }
    }

    /// Transport and admission settings.
    #[must_use]
    pub fn options(&self) -> &ApiOptions {
        &self.inner.options
    }

    fn set_state(&self, state: State) {
        *self
            .inner
            .state
            .write()
            .unwrap_or_else(PoisonError::into_inner) = state;
    }
}

/// Unix milliseconds of `time` (0 before the epoch).
fn unix_ms(time: SystemTime) -> u64 {
    time.duration_since(UNIX_EPOCH).map_or(0, |since| {
        u64::try_from(since.as_millis()).unwrap_or(u64::MAX)
    })
}
