//! Host actions (spec §4.2, §4.5; the TS SDK's `actions.ts`): typed, host-authorized,
//! idempotent, audited operations a user triggers from a feature panel (a button, a form's
//! `thenAction`, a page form's action step) or host code ([`crate::EachformServer::invoke`]).
//!
//! One call: input → JSON + input schema → the host's `authorize` → an idempotency claim per
//! (app, environment, tenant, action, key) in feature storage → `run` within the action's
//! deadline → output schema → the stored result (24 h) → one protocol `action-audit-event`.
//! Without feature storage or an audit sink ([`crate::EachformServerBuilder::on_audit`]),
//! actions fail closed (`action_unavailable`).

mod audit;
mod entry;
mod error;
pub(crate) mod idempotency;
mod run;

use std::fmt;
use std::sync::Arc;

use eachform_protocol::ActionAuditEvent;
use serde_json::Value;

use crate::context::TrustedContext;
use crate::effects::BoxFuture;
use crate::error::HostError;
use crate::resource::Authorization;

pub use error::{ActionError, ActionErrorCode};
pub use idempotency::SweepReport;
pub(crate) use run::{ActionInvocation, PreparedAction, execute_action, invoke, prepare_action};

/// An action's deadline when it sets none.
pub const DEFAULT_ACTION_TIMEOUT_MS: u64 = 10_000;
/// The longest deadline an action may set.
pub const MAX_ACTION_TIMEOUT_MS: u64 = 60_000;

/// One action call, as the host's callbacks see it.
#[derive(Debug)]
pub struct ActionCall<'a, H> {
    /// The trusted context of the call.
    pub context: &'a TrustedContext,
    /// The host's own session object.
    pub host: &'a H,
    /// The input, valid against the action's input schema.
    pub input: &'a Value,
    /// The feature whose panel triggered the call; `None` for host code.
    pub feature: Option<&'a str>,
    /// The slot or page surface of that panel; `None` for host code.
    pub slot: Option<&'a str>,
    /// The call's trace id.
    pub trace_id: &'a str,
    /// The idempotency key: one key runs the action at most once.
    pub idempotency_key: &'a str,
}

/// The host's side of an action. `authorize` runs first and must check the actor's rights
/// itself (never trust the input for identity); `run` performs the effect. Both run within the
/// action's deadline: past it the SDK stops waiting and drops the future (`authorize`: the call
/// fails; `run`: `action_timeout`, and the key stays held, then `unknown`, never run again).
pub trait ActionHandler<H>: Send + Sync {
    /// Whether the actor may do this. An error fails the call (`action_failed`).
    fn authorize<'a>(
        &'a self,
        call: &'a ActionCall<'a, H>,
    ) -> BoxFuture<'a, Result<Authorization, HostError>>;

    /// Performs the action and returns its output (valid against the output schema). An error
    /// is a definite failure: the key is released, so a retry with it runs again.
    fn run<'a>(&'a self, call: &'a ActionCall<'a, H>) -> BoxFuture<'a, Result<Value, HostError>>;
}

/// What runs a registered action: the host's handler and its deadline.
pub struct ActionRunner<H> {
    pub(crate) handler: Arc<dyn ActionHandler<H>>,
    pub(crate) timeout_ms: u64,
}

impl<H> ActionRunner<H> {
    /// `handler` with the default deadline ([`DEFAULT_ACTION_TIMEOUT_MS`]).
    pub fn new(handler: impl ActionHandler<H> + 'static) -> Self {
        Self {
            handler: Arc::new(handler),
            timeout_ms: DEFAULT_ACTION_TIMEOUT_MS,
        }
    }

    /// The deadline of `authorize` and of `run`, each: 1 to [`MAX_ACTION_TIMEOUT_MS`].
    #[must_use]
    pub const fn timeout_ms(mut self, timeout_ms: u64) -> Self {
        self.timeout_ms = timeout_ms;
        self
    }
}

impl<H> Clone for ActionRunner<H> {
    fn clone(&self) -> Self {
        Self {
            handler: Arc::clone(&self.handler),
            timeout_ms: self.timeout_ms,
        }
    }
}

impl<H> fmt::Debug for ActionRunner<H> {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("ActionRunner")
            .field("timeout_ms", &self.timeout_ms)
            .finish_non_exhaustive()
    }
}

/// Where the host records action outcomes: one protocol `action-audit-event` per call of a
/// registered action with JSON input, refused and failed ones included. It never holds the
/// input, only its digest. A failing sink is logged and never changes the outcome.
pub trait ActionAuditSink: Send + Sync {
    fn record<'a>(&'a self, event: &'a ActionAuditEvent) -> BoxFuture<'a, Result<(), HostError>>;
}

impl<F> ActionAuditSink for F
where
    F: Fn(&ActionAuditEvent) -> Result<(), HostError> + Send + Sync,
{
    fn record<'a>(&'a self, event: &'a ActionAuditEvent) -> BoxFuture<'a, Result<(), HostError>> {
        let answer = self(event);
        Box::pin(std::future::ready(answer))
    }
}

/// Host code's call of an action ([`crate::EachformServer::invoke`]).
#[derive(Debug)]
pub struct Invocation<'a, H> {
    /// The trusted context, from the host's session.
    pub context: &'a TrustedContext,
    /// The host's own session object, passed to the handler.
    pub host: &'a H,
    /// 32 lower-case hex characters; the same key never runs the action twice.
    pub idempotency_key: &'a str,
    /// The caller's W3C trace id (a fresh one when absent or invalid).
    pub trace_id: Option<&'a str>,
}

/// What a server keeps for its actions.
pub(crate) struct ActionsState {
    pub(crate) idempotency: idempotency::IdempotencyState,
    pub(crate) audit: Option<Arc<dyn ActionAuditSink>>,
}

impl ActionsState {
    pub(crate) fn new(audit: Option<Arc<dyn ActionAuditSink>>, quota: u64) -> Self {
        Self {
            idempotency: idempotency::IdempotencyState::new(quota),
            audit,
        }
    }
}
