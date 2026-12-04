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
//! | `POST /v1/guard-readiness`   | signed | 200 `{"attestation": token}`  | 400, 401, 405, 503      |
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

mod active;
mod admission;
mod attest;
pub mod auth;
mod handlers;
mod host;
mod options;
mod reload;
pub mod replay;
mod server;

use std::path::{Path, PathBuf};
use std::sync::atomic::AtomicUsize;
use std::sync::{Arc, Mutex, PoisonError, RwLock};
use std::time::{SystemTime, UNIX_EPOCH};

use eachform_protocol::{
    HealthState, HealthStatus, PROTOCOL_VERSION, RuntimeHealthReport, RuntimeMode,
};
use tokio::sync::Semaphore;

use crate::clock::Clock;
use crate::installations::{ConfigError, Installations};
use crate::killswitch::{KillSwitch, KillSwitchFile};
use crate::sandbox::SandboxEngine;
pub use active::{Active, Lease};
pub use auth::{Keys, KeysError};
pub use host::parse_allowed_hosts;
pub use options::ApiOptions;
use reload::Reloads;
pub use server::serve;

/// Default listen address: loopback only.
pub const DEFAULT_LISTEN: &str = "127.0.0.1:7171";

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
    identity: attest::Identity,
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
                identity: attest::Identity::new(),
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
