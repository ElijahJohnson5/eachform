//! The installation index (ADR-0026 outage bypass): a signed list of the tenants that have a
//! guard on each hook. While the runtime is unreachable, a guard call for a tenant the verified,
//! unexpired index proves has no guard on that hook may proceed; every other outage still fails
//! closed. The index is fetched from the runtime (signed request, response MAC) and verified
//! under the configured trust root before it is believed.

use std::sync::{Arc, Mutex, MutexGuard, PoisonError};

use eachform_protocol::signature::{SignatureError, TrustRoot, verify_envelope};
use eachform_protocol::utc::parse_utc_seconds;
use eachform_protocol::{Document, InstallationIndex};
use serde::Serialize;
use tokio::sync::watch;

use crate::effects::{Clock, Ids};
use crate::error::ConfigError;
use crate::runtime::{CallOptions, FailureKind, ResolvedRuntime, call_runtime};

const REFRESH_TIMEOUT_MS: u64 = 2000;
const DEFAULT_REFRESH_INTERVAL_MS: u64 = 60_000;
const MAX_REFRESH_INTERVAL_MS: u64 = 86_400_000;
const MIN_RETRIGGER_MS: u64 = 1000;

/// Outage bypass settings.
#[derive(Debug, Clone)]
pub struct InstallationIndexOptions {
    /// The roots the index's signing chain must lead to (`EACHFORM_TRUST_ROOT`).
    pub trust_root: TrustRoot,
    /// This environment's id, a lower-case UUID (`EACHFORM_ENVIRONMENT_ID`).
    pub environment_id: String,
    /// How often [`crate::EachformServer::spawn_installation_index_refresh`] refreshes: 0 (never)
    /// or 1000-86400000 ms. Default 60000.
    pub refresh_interval_ms: Option<u64>,
    /// Wall clock for lease and certificate checks; the server's clock by default.
    pub clock: Option<Arc<dyn Clock>>,
}

impl InstallationIndexOptions {
    /// Options with the default interval and the server's clock.
    #[must_use]
    pub fn new(trust_root: TrustRoot, environment_id: impl Into<String>) -> Self {
        Self {
            trust_root,
            environment_id: environment_id.into(),
            refresh_interval_ms: None,
            clock: None,
        }
    }
}

/// What a refresh did.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct IndexRefresh {
    /// `stored`, `unchanged`, `stale`, `not_found`, `failed` or `rejected`.
    pub outcome: &'static str,
    /// The fetched index's generation, when one verified far enough to know it.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub generation: Option<u64>,
    /// Why (`rejected`: a signature error code, `wrong_environment` or `expired`).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub detail: Option<String>,
}

impl IndexRefresh {
    fn new(outcome: &'static str, generation: Option<u64>, detail: Option<String>) -> Self {
        Self {
            outcome,
            generation,
            detail,
        }
    }
}

/// The cache's state, for health reports.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct InstallationIndexStatus {
    /// The cached index's generation.
    pub generation: Option<u64>,
    /// Its lease end.
    pub not_after: Option<String>,
    /// The highest generation seen from the runtime.
    pub highest_seen_generation: Option<u64>,
    /// Whether it may decide a bypass now.
    pub usable: bool,
    /// The last refresh, with its wall time in ms.
    pub last_refresh: Option<LastRefresh>,
}

/// A refresh and when it finished.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct LastRefresh {
    /// What it did.
    #[serde(flatten)]
    pub refresh: IndexRefresh,
    /// Unix ms.
    pub at: u64,
}

/// Why no bypass.
pub(crate) type BypassRefusal = &'static str;

struct Cached {
    index: InstallationIndex,
    valid_from: Option<i64>,
    valid_until: i64,
}

#[derive(Default)]
struct State {
    cached: Option<Cached>,
    highest_seen: Option<u64>,
    inflight: Option<watch::Receiver<Option<IndexRefresh>>>,
    last_refresh: Option<LastRefresh>,
    requested_for: u64,
    requested_at: Option<u64>,
}

/// The verified index and its refresh.
pub(crate) struct IndexCache {
    app_id: String,
    environment: String,
    environment_id: String,
    trust: TrustRoot,
    pub(crate) refresh_interval_ms: u64,
    clock: Arc<dyn Clock>,
    deadline_clock: Arc<dyn Clock>,
    ids: Arc<dyn Ids>,
    runtime: Arc<ResolvedRuntime>,
    state: Mutex<State>,
}

impl std::fmt::Debug for IndexCache {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("IndexCache")
            .field("environment_id", &self.environment_id)
            .finish_non_exhaustive()
    }
}

struct ClearInflight<'a>(&'a Mutex<State>);

impl Drop for ClearInflight<'_> {
    fn drop(&mut self) {
        self.0
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .inflight = None;
    }
}

fn is_uuid(text: &str) -> bool {
    let groups: Vec<&str> = text.split('-').collect();
    groups.iter().map(|g| g.len()).eq([8, 4, 4, 4, 12])
        && groups
            .iter()
            .all(|g| g.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f')))
}

impl IndexCache {
    pub(crate) fn new(
        identity: (&str, &str),
        options: InstallationIndexOptions,
        runtime: Arc<ResolvedRuntime>,
        clock: Arc<dyn Clock>,
        ids: Arc<dyn Ids>,
    ) -> Result<Self, ConfigError> {
        if !is_uuid(&options.environment_id) {
            return Err(ConfigError::new(
                "installationIndex.environmentId must be the environment id (a lower-case UUID)",
            ));
        }
        let interval = options
            .refresh_interval_ms
            .unwrap_or(DEFAULT_REFRESH_INTERVAL_MS);
        if interval != 0 && !(1000..=MAX_REFRESH_INTERVAL_MS).contains(&interval) {
            return Err(ConfigError::new(format!(
                "installationIndex.refreshIntervalMs must be 0 or an integer from 1000 to {MAX_REFRESH_INTERVAL_MS}"
            )));
        }
        Ok(Self {
            app_id: identity.0.to_owned(),
            environment: identity.1.to_owned(),
            environment_id: options.environment_id,
            trust: options.trust_root,
            refresh_interval_ms: interval,
            clock: options.clock.unwrap_or_else(|| Arc::clone(&clock)),
            deadline_clock: clock,
            ids,
            runtime,
            state: Mutex::new(State::default()),
        })
    }

    fn state(&self) -> MutexGuard<'_, State> {
        self.state.lock().unwrap_or_else(PoisonError::into_inner)
    }

    fn now_seconds(&self) -> i64 {
        i64::try_from(self.clock.unix_ms() / 1000).unwrap_or(i64::MAX)
    }

    /// Records a generation the runtime reported; a newer one than the cached index starts a
    /// background refresh (at most once a second per generation).
    pub(crate) fn observe(self: &Arc<Self>, generation: u64) {
        let now = self.deadline_clock.deadline_ms();
        {
            let mut state = self.state();
            if state.highest_seen.is_none_or(|seen| generation > seen) {
                state.highest_seen = Some(generation);
            }
            if generation == 0 {
                return;
            }
            let cached = state.cached.as_ref().map_or(0, |c| c.index.generation);
            if generation <= cached {
                return;
            }
            let recent = state
                .requested_at
                .is_some_and(|at| now.saturating_sub(at) < MIN_RETRIGGER_MS);
            if generation <= state.requested_for && recent {
                return;
            }
        }
        if let Ok(handle) = tokio::runtime::Handle::try_current() {
            let cache = Arc::clone(self);
            handle.spawn(async move {
                let _ignored = cache.refresh().await;
            });
        }
    }

    /// Fetches and verifies the index. Concurrent calls share one fetch.
    pub(crate) async fn refresh(&self) -> IndexRefresh {
        let (sender, waiting) = {
            let mut state = self.state();
            if let Some(receiver) = &state.inflight {
                (None, Some(receiver.clone()))
            } else {
                let (sender, receiver) = watch::channel(None);
                state.inflight = Some(receiver);
                state.requested_for = state.requested_for.max(state.highest_seen.unwrap_or(0));
                state.requested_at = Some(self.deadline_clock.deadline_ms());
                (Some(sender), None)
            }
        };
        if let Some(mut receiver) = waiting {
            let result = receiver
                .wait_for(Option::is_some)
                .await
                .ok()
                .and_then(|value| value.clone());
            return result.unwrap_or_else(|| {
                IndexRefresh::new("failed", None, Some("refresh cancelled".to_owned()))
            });
        }
        // Clears the in-flight marker even if this future is dropped mid-fetch.
        let clear = ClearInflight(&self.state);
        let result = self.fetch().await;
        self.state().last_refresh = Some(LastRefresh {
            refresh: result.clone(),
            at: self.clock.unix_ms(),
        });
        drop(clear);
        if let Some(sender) = sender {
            let _ignored = sender.send(Some(result.clone()));
        }
        result
    }

    async fn fetch(&self) -> IndexRefresh {
        let deadline = self.deadline_clock.deadline_ms() + REFRESH_TIMEOUT_MS;
        let result = call_runtime(
            &self.runtime,
            self.deadline_clock.as_ref(),
            self.ids.as_ref(),
            CallOptions {
                method: http::Method::GET,
                path: "/v1/installation-index",
                body: None,
                signed: true,
                deadline,
                max_response_bytes: Document::SignedEnvelope.limits().max_bytes,
            },
        )
        .await;
        let body = match result {
            Ok(body) => body,
            Err(failure)
                if failure.kind == FailureKind::HttpStatus && failure.status == Some(404) =>
            {
                tracing::debug!(detail = %failure.detail, "eachform.index.not_found");
                return IndexRefresh::new("not_found", None, Some(failure.detail));
            }
            Err(failure) => {
                tracing::warn!(kind = failure.kind.as_str(), detail = %failure.detail, "eachform.index.refresh_failed");
                let detail = format!("{}: {}", failure.kind.as_str(), failure.detail);
                return IndexRefresh::new("failed", None, Some(detail));
            }
        };
        let now = self.now_seconds();
        let verified = match verify_envelope::<InstallationIndex>(&body, &self.trust, now) {
            Ok(verified) => verified,
            Err(error) => {
                let code = SignatureError::code(&error);
                tracing::error!(code, "eachform.index.rejected");
                return IndexRefresh::new("rejected", None, Some(code.to_owned()));
            }
        };
        let index = verified.payload;
        let generation = Some(index.generation);
        if index.app != self.app_id
            || index.environment.name != self.environment
            || index.environment.id != self.environment_id
        {
            tracing::error!(code = "wrong_environment", "eachform.index.rejected");
            return IndexRefresh::new("rejected", generation, Some("wrong_environment".to_owned()));
        }
        let certificate = verified.certificate.as_ref();
        let valid_from = certificate.and_then(|c| parse_utc_seconds(&c.not_before));
        let lease = parse_utc_seconds(&index.not_after).unwrap_or(i64::MIN);
        let cert_end = certificate.map_or(i64::MAX, |c| {
            parse_utc_seconds(&c.not_after).unwrap_or(i64::MIN)
        });
        let valid_until = lease.min(cert_end);
        if now >= valid_until {
            tracing::warn!(code = "expired", "eachform.index.rejected");
            return IndexRefresh::new("rejected", generation, Some("expired".to_owned()));
        }
        let mut state = self.state();
        if state
            .highest_seen
            .is_none_or(|seen| index.generation > seen)
        {
            state.highest_seen = Some(index.generation);
        }
        if let Some(cached) = &state.cached {
            if index.generation < cached.index.generation {
                return IndexRefresh::new("stale", generation, None);
            }
            if index.generation == cached.index.generation {
                return IndexRefresh::new("unchanged", generation, None);
            }
        }
        tracing::info!(generation = index.generation, "eachform.index.updated");
        state.cached = Some(Cached {
            index,
            valid_from,
            valid_until,
        });
        IndexRefresh::new("stored", generation, None)
    }

    fn usable<'a>(&self, state: &'a State) -> Result<&'a Cached, BypassRefusal> {
        let now = self.now_seconds();
        let cached = state.cached.as_ref().ok_or("no_index")?;
        if cached.valid_from.is_some_and(|from| now < from) || now >= cached.valid_until {
            return Err("index_expired");
        }
        if state
            .highest_seen
            .is_some_and(|seen| cached.index.generation < seen)
        {
            return Err("index_older_than_seen");
        }
        Ok(cached)
    }

    /// The generation that proves `tenant` has no guard on `hook`, or why there is no proof.
    pub(crate) fn check(&self, tenant: &str, hook: &str) -> Result<u64, BypassRefusal> {
        let state = self.state();
        let cached = self.usable(&state)?;
        if cached.index.has_guard(tenant, hook) {
            return Err("tenant_has_guard");
        }
        Ok(cached.index.generation)
    }

    /// Whether the cached index proves `tenant` has no feature UI in `slot` (ADR-0031: a region
    /// or menu render then skips the runtime). Only a usable index proves anything.
    pub(crate) fn proves_no_panel(&self, tenant: &str, slot: &str) -> bool {
        let state = self.state();
        self.usable(&state)
            .is_ok_and(|cached| !cached.index.has_panel(tenant, slot))
    }

    pub(crate) fn status(&self) -> InstallationIndexStatus {
        let state = self.state();
        InstallationIndexStatus {
            generation: state.cached.as_ref().map(|c| c.index.generation),
            not_after: state.cached.as_ref().map(|c| c.index.not_after.clone()),
            highest_seen_generation: state.highest_seen,
            usable: self.usable(&state).is_ok(),
            last_refresh: state.last_refresh.clone(),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::is_uuid;

    #[test]
    fn uuids() {
        assert!(is_uuid("0193a1b2-0000-7000-8000-00000000e2a1"));
        assert!(!is_uuid("0193A1B2-0000-7000-8000-00000000e2a1"));
        assert!(!is_uuid("0193a1b2"));
    }
}
