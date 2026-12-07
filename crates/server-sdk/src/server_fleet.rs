//! The server's guard fleet (ADR-0021) and warm-up calls.

use serde_json::Value;

use crate::guard_fleet::{ReadinessRequest, ReadinessResult, open_attestation, request_readiness};
use crate::server::EachformServer;
use crate::warm_up::{WarmUp, warm_up};

impl<H: Send + Sync + 'static> EachformServer<H> {
    /// The guard fleet's member names, in order.
    #[must_use]
    pub fn guard_fleet_members(&self) -> Vec<String> {
        self.inner.fleet.keys().cloned().collect()
    }

    /// Asks fleet member `member` for a readiness attestation for a tenant and hook: its
    /// instance and boot, the generation it serves, its lease, the guard set it enforces and
    /// whether its kill switch denies the hook. Verified (MAC, kind, challenge) before it is
    /// returned. Never errors; `timeout_ms` defaults to 2,000.
    pub async fn attest_guard_readiness(
        &self,
        member: &str,
        request: ReadinessRequest<'_>,
        timeout_ms: Option<u64>,
    ) -> ReadinessResult {
        let inner = self.inner.as_ref();
        let Some(runtime) = inner.fleet.get(member) else {
            return ReadinessResult::NotReady {
                detail: format!("guard fleet member {member} is not configured"),
                runtime_error: None,
            };
        };
        request_readiness(
            runtime,
            inner.clock.as_ref(),
            inner.ids.as_ref(),
            request,
            timeout_ms,
        )
        .await
    }

    /// The verified claims of an attestation token (a receipt's or a readiness answer's) under
    /// fleet member `member`'s key; `None` if it does not verify or the member is unknown.
    #[must_use]
    pub fn open_guard_attestation(&self, member: &str, token: &str) -> Option<Value> {
        let runtime = self.inner.fleet.get(member)?;
        open_attestation(runtime, token)
    }

    /// Probes the runtime once (an unsigned `GET /v1/health`) and logs whether it is reachable;
    /// `None` without a runtime. [`crate::EachformServerBuilder::warm_up`] runs it at build.
    pub async fn warm_up(&self) -> Option<WarmUp> {
        let inner = self.inner.as_ref();
        let runtime = inner.runtime.as_ref()?;
        Some(warm_up(runtime, inner.clock.as_ref(), inner.ids.as_ref()).await)
    }
}
