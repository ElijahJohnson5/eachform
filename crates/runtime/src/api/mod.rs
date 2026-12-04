//! The runtime's private HTTP API (`protocol/README.md`, "Runtime private API"). Bodies are the
//! protocol's documents: requests are decoded with [`eachform_protocol::decode`], responses are
//! built from its types.
//!
//! | Route                        | Auth   | Success                       | Other statuses          |
//! | ---------------------------- | ------ | ----------------------------- | ----------------------- |
//! | `GET /v1/health`             | none   | 200 `runtime-health`          | 405, 421                |
//! | `POST /v1/evaluate-guard`    | signed | 200 `evaluation-outcome`      | 400, 401, 405, 503      |
//! | `POST /v1/resolve-slot`      | signed | 200 `slot-resolution`         | 400, 401, 405, 503      |
//! | `GET /v1/installation-index` | signed | 200 index `signed-envelope`   | 400, 401, 404, 405      |
//! | anything else                | none   | —                             | 404                     |
//!
//! - **Managed mode** ([`Runtime::start_managed`]): `installation-index` returns the active
//!   snapshot's signed index envelope byte for byte, also after the lease ended (the host SDK
//!   checks `notAfter` itself); a signed `404` `not_found` in local mode or before any snapshot
//!   is active. Without a snapshot within its lease, `evaluate-guard` answers `200`
//!   `unavailable` (`snapshot_expired` once the lease ended, `state_unknown` before any
//!   snapshot) and `resolve-slot` answers `200` with no panels: required guards fail closed and
//!   never `503`. Health reports `mode`, `state` and the lease's `notAfter`.
//! - **Kill switch** ([`crate::killswitch`]), both modes: checked after the input is validated;
//!   a deny is `denied` `kill_switch`, a disable removes the feature's guards and panels.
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
//! - **503**: in local mode, the installation state is unknown (configuration failed to reload;
//!   never mapped to "nothing installed"), or the replay cache partition of the request's key id or tenant is full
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
//! verification) carries `x-eachform-key-id` and `x-eachform-response-signature`, a MAC over the
//! status and the exact body bytes sent, bound to that request (`protocol/README.md`, "Signed
//! responses"). 401s, the 400s before verification, unrouted 404s, 405 and health never do
//! (the `installation-index` 404 is signed).

mod admission;
pub mod auth;
mod handlers;
mod host;
pub mod replay;
mod server;

use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex, PoisonError, RwLock};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use eachform_protocol::utc::UnixSeconds;
use eachform_protocol::{
    HealthState, HealthStatus, PROTOCOL_VERSION, RuntimeHealthReport, RuntimeMode,
};
use hyper::body::Bytes;
use tokio::sync::Semaphore;

use crate::clock::Clock;
use crate::installations::{ConfigError, Installations};
use crate::killswitch::{KillSwitch, KillSwitchFile};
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
            max_body_bytes: eachform_protocol::Document::GuardEnvelope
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
            max_clock_skew: Duration::from_millis(eachform_protocol::signing::MAX_CLOCK_SKEW_MS),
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

/// One generation as served: the verified installations and, in managed mode, the snapshot's
/// lease and installation index. Requests take one `Arc<Active>` and keep it (spec §5.2: one
/// generation per request); activation replaces the whole value at once.
#[derive(Debug)]
pub struct Active {
    installations: Arc<Installations>,
    lease: Option<Lease>,
    /// Set the first time the lease is seen ended. Expiry is one-way: a wall clock that later
    /// steps back before `notAfter` must not make this generation eligible again.
    expired: AtomicBool,
}

impl Active {
    /// A generation without a lease (local mode).
    #[must_use]
    pub fn local(installations: Installations) -> Self {
        Self {
            installations: Arc::new(installations),
            lease: None,
            expired: AtomicBool::new(false),
        }
    }

    /// A managed generation with its lease.
    #[must_use]
    pub fn managed(installations: Installations, lease: Lease) -> Self {
        Self {
            installations: Arc::new(installations),
            lease: Some(lease),
            expired: AtomicBool::new(false),
        }
    }

    /// The verified installations.
    #[must_use]
    pub fn installations(&self) -> &Arc<Installations> {
        &self.installations
    }

    /// The lease (managed mode).
    #[must_use]
    pub fn lease(&self) -> Option<&Lease> {
        self.lease.as_ref()
    }

    /// Whether the lease has ended at `now`, or was already seen ended at an earlier check.
    /// Never true without a lease (local mode).
    fn lease_ended(&self, now: UnixSeconds) -> bool {
        let Some(lease) = &self.lease else {
            return false;
        };
        if self.expired.load(Ordering::Acquire) {
            return true;
        }
        if now >= lease.not_after {
            self.expired.store(true, Ordering::Release);
            return true;
        }
        false
    }
}

/// What bounds a managed generation (ADR-0008).
#[derive(Debug, Clone)]
pub struct Lease {
    /// `notAfter` of the snapshot, Unix seconds.
    pub not_after: UnixSeconds,
    /// The same as `utcSeconds` text.
    pub not_after_text: String,
    /// Object digest of the snapshot.
    pub snapshot_digest: String,
    /// The signed installation index envelope, canonical JSON bytes (`GET /v1/installation-index`).
    pub index_envelope: Bytes,
}

/// Installation state as the API sees it.
#[derive(Debug, Clone)]
enum State {
    /// Fully loaded and verified.
    Known(Arc<Active>),
    /// Local mode: loading failed; guards answer 503 until a reload succeeds. Managed mode: no
    /// valid snapshot; guards answer `unavailable` `state_unknown`.
    Unknown,
}

/// The state one request is served with.
#[derive(Debug, Clone)]
pub(crate) enum Serving {
    /// Verified and, in managed mode, within its lease.
    Active(Arc<Active>),
    /// Managed mode: the lease ended (`now >= notAfter`). Nothing runs; slots are empty.
    Expired(Arc<Active>),
    /// No verified state.
    Unknown,
}

/// How the runtime gets its installations.
#[derive(Debug)]
enum Source {
    /// `eachform.local.json`, reloaded on SIGHUP.
    Local(PathBuf),
    /// Signed snapshots from the control plane (`crate::managed`).
    Managed,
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
    source: Source,
    clock: Arc<dyn Clock>,
    state: RwLock<State>,
    kill_switch: RwLock<Option<KillSwitchFile>>,
    no_kill_switch: Arc<KillSwitch>,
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
            Source::Local(config_path.to_path_buf()),
            keys,
            engine,
            options,
            State::Known(Arc::new(Active::local(installations))),
            started,
            crate::clock::system(),
        ))
    }

    /// A managed-mode runtime with no installation state yet (`unknown`: guards answer
    /// `unavailable` `state_unknown`, slots are empty). [`crate::managed::Syncer`] restores the
    /// persisted state and activates signed snapshots on it. `clock` decides lease expiry.
    #[must_use]
    pub fn start_managed(
        keys: Keys,
        engine: SandboxEngine,
        options: ApiOptions,
        clock: Arc<dyn Clock>,
    ) -> Self {
        Self::with_state(
            Source::Managed,
            keys,
            engine,
            options,
            State::Unknown,
            SystemTime::now(),
            clock,
        )
    }

    fn with_state(
        source: Source,
        keys: Keys,
        engine: SandboxEngine,
        options: ApiOptions,
        state: State,
        started: SystemTime,
        clock: Arc<dyn Clock>,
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
                source,
                clock,
                reloads: Mutex::new(Reloads {
                    latest: 0,
                    activated: match &state {
                        State::Known(active) => Some((
                            active.installations.generation(),
                            active.installations.content_digest().to_owned(),
                        )),
                        State::Unknown => None,
                    },
                }),
                reloads_running: AtomicUsize::new(0),
                state: RwLock::new(state),
                kill_switch: RwLock::new(None),
                no_kill_switch: Arc::new(KillSwitch::none()),
            }),
        }
    }

    /// Whether this runtime syncs signed snapshots (managed mode).
    #[must_use]
    pub fn is_managed(&self) -> bool {
        matches!(self.inner.source, Source::Managed)
    }

    /// `local` or `managed`.
    #[must_use]
    pub fn mode(&self) -> RuntimeMode {
        if self.is_managed() {
            RuntimeMode::Managed
        } else {
            RuntimeMode::Local
        }
    }

    /// The clock lease decisions use.
    #[must_use]
    pub fn clock(&self) -> &Arc<dyn Clock> {
        &self.inner.clock
    }

    /// The sandbox engine guard modules load into.
    #[must_use]
    pub fn engine(&self) -> &SandboxEngine {
        &self.inner.engine
    }

    /// Reads the host-local kill switch from `path` (start semantics: a missing or invalid file
    /// denies everything) and keeps it in force until [`Self::poll_kill_switch`] sees a change.
    pub fn set_kill_switch_file(&self, path: &Path) {
        let file = KillSwitchFile::open(path);
        *self
            .inner
            .kill_switch
            .write()
            .unwrap_or_else(PoisonError::into_inner) = Some(file);
        self.report_kill_switch_issues();
    }

    /// Re-reads the kill switch file if it changed. `true` when the policy in force or its
    /// error changed, so an ack should report it; an invalid file keeps the previous policy
    /// (see [`Self::kill_switch_error`]).
    pub fn poll_kill_switch(&self) -> bool {
        let before = self.kill_switch();
        let changed = self
            .inner
            .kill_switch
            .write()
            .unwrap_or_else(PoisonError::into_inner)
            .as_mut()
            .is_some_and(KillSwitchFile::poll);
        if changed && !Arc::ptr_eq(&before, &self.kill_switch()) {
            self.report_kill_switch_issues();
        }
        changed
    }

    /// The kill switch in force (an empty policy without a policy file).
    #[must_use]
    pub fn kill_switch(&self) -> Arc<KillSwitch> {
        self.inner
            .kill_switch
            .read()
            .unwrap_or_else(PoisonError::into_inner)
            .as_ref()
            .map_or_else(
                || Arc::clone(&self.inner.no_kill_switch),
                KillSwitchFile::current,
            )
    }

    /// Why the kill switch file is not in force as written: it is invalid now (the previous
    /// policy stays), or a `disable` entry lacks `overrideRequired` for a feature with guards.
    /// Returns an ack error code (`kill_switch_invalid` or `kill_switch_override_required`)
    /// and the detail.
    #[must_use]
    pub fn kill_switch_error(&self) -> Option<(&'static str, String)> {
        let file_error = self
            .inner
            .kill_switch
            .read()
            .unwrap_or_else(PoisonError::into_inner)
            .as_ref()
            .and_then(|file| file.error().map(str::to_owned));
        if let Some(error) = file_error {
            return Some(("kill_switch_invalid", error));
        }
        let installations = self.installations();
        self.kill_switch()
            .issues(installations.as_deref())
            .into_iter()
            .next()
            .map(|issue| ("kill_switch_override_required", issue))
    }

    /// Logs `disable` entries that cannot take effect on the active installations.
    pub(crate) fn report_kill_switch_issues(&self) {
        let installations = self.installations();
        for issue in self.kill_switch().issues(installations.as_deref()) {
            tracing::error!(%issue, "kill switch entry rejected");
        }
    }

    /// The state a request is served with: the active generation, unless its lease has ended
    /// by the runtime's clock. Once ended, it stays ended for this generation.
    pub(crate) fn serving(&self) -> Serving {
        let state = self
            .inner
            .state
            .read()
            .unwrap_or_else(PoisonError::into_inner)
            .clone();
        match state {
            State::Unknown => Serving::Unknown,
            State::Known(active) => {
                if active.lease_ended(self.inner.clock.now()) {
                    Serving::Expired(active)
                } else {
                    Serving::Active(active)
                }
            }
        }
    }

    /// The active generation (expired or not), if any.
    #[must_use]
    pub fn active(&self) -> Option<Arc<Active>> {
        match &*self
            .inner
            .state
            .read()
            .unwrap_or_else(PoisonError::into_inner)
        {
            State::Known(active) => Some(Arc::clone(active)),
            State::Unknown => None,
        }
    }

    /// Managed mode: makes `active` the served generation in one swap. Requests already in
    /// flight keep the generation they took. The caller ([`crate::managed`]) has verified
    /// everything and decided that the generation moves forward.
    pub(crate) fn activate(&self, active: Active) {
        self.set_state(State::Known(Arc::new(active)));
        self.report_kill_switch_issues();
    }

    /// The health report (`GET /v1/health`).
    #[must_use]
    pub fn health_report(&self) -> RuntimeHealthReport {
        let runtime_version = env!("CARGO_PKG_VERSION").to_owned();
        let mode = Some(self.mode());
        let (active, state) = match self.serving() {
            Serving::Active(active) => (active, HealthState::Active),
            Serving::Expired(active) => (active, HealthState::Expired),
            Serving::Unknown => {
                return RuntimeHealthReport::Unknown {
                    status: HealthStatus::Ok,
                    protocol: PROTOCOL_VERSION,
                    runtime_version,
                    mode,
                    state: Some(HealthState::Unknown),
                };
            }
        };
        RuntimeHealthReport::Known {
            status: HealthStatus::Ok,
            protocol: PROTOCOL_VERSION,
            generation: active.installations.generation(),
            runtime_version,
            mode,
            state: Some(state),
            not_after: active
                .lease
                .as_ref()
                .map(|lease| lease.not_after_text.clone()),
        }
    }

    fn config_path(&self) -> Result<&Path, ConfigError> {
        match &self.inner.source {
            Source::Local(path) => Ok(path),
            Source::Managed => Err(ConfigError::new(
                "managed mode has no configuration file to reload",
            )),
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
        let config_path = self.config_path()?;
        let attempt = self.begin_reload();
        let loaded = Installations::load(config_path, &self.inner.engine);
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
        let config_path = self.config_path()?.to_path_buf();
        let attempt = self.begin_reload();
        if self.inner.reloads_running.load(Ordering::Acquire) >= MAX_RUNNING_RELOADS {
            return self.fail_reload(
                attempt,
                ConfigError::new("earlier reloads are still running"),
            );
        }
        let running = RunningReload::enter(self.clone());
        let task = tokio::task::spawn_blocking(move || {
            Installations::load(&config_path, &running.0.inner.engine)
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
        self.set_state(State::Known(Arc::new(Active::local(installations))));
        drop(reloads);
        self.report_kill_switch_issues();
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

    /// The active installations (in managed mode also when the lease has ended), or `None`
    /// while the state is unknown.
    #[must_use]
    pub fn installations(&self) -> Option<Arc<Installations>> {
        self.active()
            .map(|active| Arc::clone(&active.installations))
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
