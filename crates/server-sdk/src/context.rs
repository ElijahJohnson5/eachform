//! The trusted context: tenant and actor as the host derived them from its own verified session,
//! never from a request body, query string or slot context.

use bytes::Bytes;
use eachform_protocol::{Actor as WireActor, HostContext};
use serde::Serialize;

use crate::effects::BoxFuture;
use crate::error::HostError;

/// Tenant and actor from the host's verified session (cookie, token, server-side session).
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TrustedContext {
    /// Host tenant id (protocol `opaqueId`: printable ASCII subset, 1-128 characters).
    pub tenant_id: String,
    /// The signed-in user.
    pub actor: Actor,
    /// The IANA time zone "today" is in for this request (ADR-0037), from the host's own data.
    /// It never leaves the process: it is not sent to the runtime.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub time_zone: Option<String>,
}

impl TrustedContext {
    /// A context without a time zone.
    #[must_use]
    pub fn new(tenant_id: impl Into<String>, actor: Actor) -> Self {
        Self {
            tenant_id: tenant_id.into(),
            actor,
            time_zone: None,
        }
    }

    /// The same context in `time_zone`.
    #[must_use]
    pub fn with_time_zone(mut self, time_zone: impl Into<String>) -> Self {
        self.time_zone = Some(time_zone.into());
        self
    }
}

/// The acting user.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct Actor {
    /// Host user id (`opaqueId`).
    pub id: String,
    /// Host role names (`^[a-z][a-z0-9_.:-]*$`), unique, at most 32, in the host's order.
    pub roles: Vec<String>,
}

impl Actor {
    /// An actor with `roles`.
    #[must_use]
    pub fn new(id: impl Into<String>, roles: impl IntoIterator<Item = impl Into<String>>) -> Self {
        Self {
            id: id.into(),
            roles: roles.into_iter().map(Into::into).collect(),
        }
    }
}

/// What the host's session resolves to: the trusted context and the host's own object (`H`, e.g.
/// its membership record), which only ever reaches host callbacks and never the runtime.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Resolved<H> {
    /// The only part that leaves the process (without the time zone).
    pub context: TrustedContext,
    /// The host's own session or actor object.
    pub host: H,
}

/// Resolves the trusted context of a browser request from the host's session. `Ok(None)` is no
/// session: the route answers `401`. An error is a `500` with a diagnostic id.
pub trait ResolveContext<H>: Send + Sync {
    /// The context of `request`, from the host's session only.
    fn resolve<'a>(
        &'a self,
        request: &'a http::Request<Bytes>,
    ) -> BoxFuture<'a, Result<Option<Resolved<H>>, HostError>>;
}

/// A context the host already resolved (e.g. in its framework's middleware), or none.
impl<H: Clone + Send + Sync> ResolveContext<H> for Option<Resolved<H>> {
    fn resolve<'a>(
        &'a self,
        _request: &'a http::Request<Bytes>,
    ) -> BoxFuture<'a, Result<Option<Resolved<H>>, HostError>> {
        Box::pin(async move { Ok(self.clone()) })
    }
}

/// `true` for a valid, non-zero W3C trace id (32 lower-case hex characters).
#[must_use]
pub fn is_trace_id(value: &str) -> bool {
    value.len() == 32
        && value
            .bytes()
            .all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
        && value.bytes().any(|b| b != b'0')
}

/// The protocol `hostContext`: app, environment, tenant, actor and trace id. The time zone and
/// the host object stay in the process. Patterns are checked by the document's validation.
pub(crate) fn host_context(
    app_id: &str,
    environment: &str,
    context: &TrustedContext,
    trace_id: &str,
) -> HostContext {
    HostContext {
        app_id: app_id.to_owned(),
        environment: environment.to_owned(),
        tenant_id: context.tenant_id.clone(),
        actor: WireActor {
            id: context.actor.id.clone(),
            roles: context.actor.roles.clone(),
        },
        trace_id: trace_id.to_owned(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn trace_ids() {
        assert!(is_trace_id("4bf92f3577b34da6a3ce929d0e0e4736"));
        assert!(!is_trace_id(&"0".repeat(32)));
        assert!(!is_trace_id("4BF92F3577B34DA6A3CE929D0E0E4736"));
        assert!(!is_trace_id("4bf92f"));
    }

    #[test]
    fn the_time_zone_never_reaches_the_host_context() {
        let context =
            TrustedContext::new("t", Actor::new("u", ["b", "a"])).with_time_zone("Europe/Berlin");
        let wire = host_context("app", "env", &context, "x");
        let json = serde_json::to_value(&wire).unwrap_or_default();
        assert_eq!(json["actor"]["roles"], serde_json::json!(["b", "a"]));
        assert!(!json.to_string().contains("Berlin"));
    }
}
