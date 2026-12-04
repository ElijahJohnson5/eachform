//! Transport and admission settings.

use std::time::{Duration, SystemTime};

use super::replay;
use crate::sandbox::Limits;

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
    ///
    /// [`Runtime`]: super::Runtime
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
    ///
    /// [`Runtime::reload_with_timeout`]: super::Runtime::reload_with_timeout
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
