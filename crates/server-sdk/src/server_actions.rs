//! The server's action calls from host code: [`EachformServer::invoke`] and
//! [`EachformServer::sweep_action_results`].

use serde_json::Value;

use crate::actions::{ActionError, ActionInvocation, Invocation, SweepReport, invoke};
use crate::context::is_trace_id;
use crate::error::{ConfigError, HostError};
use crate::server::EachformServer;

/// Most pages one [`EachformServer::sweep_action_results`] call may sweep.
const MAX_SWEEP_PAGES: u32 = 10_000;

impl<H: Send + Sync + 'static> EachformServer<H> {
    /// Calls a registered action from host code, exactly as a panel's button would: input
    /// schema, the host's `authorize`, the idempotency claim, `run`, the output schema, the
    /// stored result and one audit event. Returns the output (the stored one for a replayed
    /// key).
    ///
    /// # Errors
    ///
    /// [`ActionError`] for every call that did not succeed; its
    /// [`ActionError::to_problem_details`] is safe to answer with.
    pub async fn invoke(
        &self,
        name: &str,
        input: &Value,
        invocation: Invocation<'_, H>,
    ) -> Result<Value, ActionError> {
        let inner = self.inner.as_ref();
        let trace_id = invocation
            .trace_id
            .filter(|id| is_trace_id(id))
            .map_or_else(|| inner.ids.trace_id(), str::to_owned);
        let call = ActionInvocation {
            context: invocation.context,
            host: invocation.host,
            idempotency_key: invocation.idempotency_key.to_owned(),
            trace_id,
            feature: None,
            slot: None,
            panel_id: None,
            trigger: None,
        };
        invoke(inner, name, input, call).await
    }

    /// Deletes a tenant's stored action results past their retention, from its first entry and
    /// at most `max_pages` pages of 64 (1 to 10,000). New calls sweep a page now and then on
    /// their own; this is for a scheduled job that keeps storage small.
    ///
    /// # Errors
    ///
    /// Without feature storage, with `max_pages` out of range, or when storage fails.
    pub async fn sweep_action_results(
        &self,
        tenant_id: &str,
        max_pages: u32,
    ) -> Result<SweepReport, HostError> {
        let inner = self.inner.as_ref();
        let Some(storage) = &inner.storage else {
            return Err(Box::new(ConfigError::new(
                "sweep_action_results needs storage",
            )));
        };
        if !(1..=MAX_SWEEP_PAGES).contains(&max_pages) {
            return Err(Box::new(ConfigError::new(format!(
                "max_pages must be from 1 to {MAX_SWEEP_PAGES}"
            ))));
        }
        let port = inner.actions.idempotency.port(storage);
        port.sweep_tenant(tenant_id, inner.clock.unix_ms(), max_pages)
            .await
            .map_err(HostError::from)
    }
}
