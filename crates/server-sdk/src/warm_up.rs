//! The warm-up probe (the TS SDK's `warmUpConnection`): one unsigned `GET /v1/health` at
//! startup whose answer decides nothing (it is not authenticated). It tells the operator at once
//! whether the runtime is reachable (`eachform.runtime.connected`, or
//! `eachform.runtime.unreachable_at_startup`) and resolves the runtime's address and TLS roots
//! before the first guard.

use std::sync::Arc;

use crate::effects::{Clock, Ids};
use crate::runtime::{CallOptions, FailureKind, ResolvedRuntime, call_runtime};

/// Upper bound of the probe.
const WARM_UP_TIMEOUT_MS: u64 = 1000;
const MAX_WARM_UP_BYTES: usize = 4096;

/// How the warm-up probe ended.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct WarmUp {
    /// Something answered with HTTP (any status).
    pub connected: bool,
    /// How long it took on the deadline clock.
    pub latency_ms: u64,
    /// `HTTP 200`, or the failure.
    pub detail: String,
}

/// Probes the runtime once and logs the result. Never fails.
pub(crate) async fn warm_up(runtime: &ResolvedRuntime, clock: &dyn Clock, ids: &dyn Ids) -> WarmUp {
    let started = clock.deadline_ms();
    let result = call_runtime(
        runtime,
        clock,
        ids,
        CallOptions {
            method: http::Method::GET,
            path: "/v1/health",
            body: None,
            signed: false,
            deadline: started + WARM_UP_TIMEOUT_MS,
            max_response_bytes: MAX_WARM_UP_BYTES,
        },
    )
    .await;
    let latency_ms = clock.deadline_ms().saturating_sub(started);
    let warm_up = match result {
        Ok(_) => WarmUp {
            connected: true,
            latency_ms,
            detail: "HTTP 200".to_owned(),
        },
        Err(failure) => WarmUp {
            // Any HTTP answer means the runtime is there.
            connected: matches!(
                failure.kind,
                FailureKind::HttpStatus | FailureKind::ResponseTooLarge
            ),
            latency_ms,
            detail: format!("{}: {}", failure.kind.as_str(), failure.detail),
        },
    };
    if warm_up.connected {
        tracing::info!(latency_ms, detail = %warm_up.detail, "eachform.runtime.connected");
    } else {
        tracing::warn!(latency_ms, detail = %warm_up.detail, "eachform.runtime.unreachable_at_startup");
    }
    warm_up
}

/// Starts the probe on the current Tokio runtime, if there is one.
pub(crate) fn spawn_warm_up(
    runtime: &Arc<ResolvedRuntime>,
    clock: &Arc<dyn Clock>,
    ids: &Arc<dyn Ids>,
) {
    let Ok(handle) = tokio::runtime::Handle::try_current() else {
        tracing::debug!("eachform.runtime.warm_up_skipped: no Tokio runtime");
        return;
    };
    let (runtime, clock, ids) = (Arc::clone(runtime), Arc::clone(clock), Arc::clone(ids));
    drop(handle.spawn(async move {
        warm_up(&runtime, clock.as_ref(), ids.as_ref()).await;
    }));
}
