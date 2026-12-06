//! Host resources: the host's own authorization and resolver for data a feature's panel reads.
//! The SDK validates the input before calling them and the output after, with the schemas the
//! contract carries; a refusal, an error, nothing found or invalid output drops the panel.

use serde_json::Value;

use crate::context::TrustedContext;
use crate::effects::BoxFuture;
use crate::error::HostError;

/// One resource call, as the host's callbacks see it.
#[derive(Debug)]
pub struct ResourceCall<'a, H> {
    /// The trusted context of the request.
    pub context: &'a TrustedContext,
    /// The host's own session object.
    pub host: &'a H,
    /// The input, valid against the resource's input schema.
    pub input: &'a Value,
    /// The feature whose panel asks.
    pub feature: &'a str,
    /// The slot the panel renders in.
    pub slot: &'a str,
    /// The request's trace id.
    pub trace_id: &'a str,
}

/// A host's decision on one resource call.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Authorization {
    /// The actor may read this.
    Allow,
    /// The actor may not: the panel is dropped and nothing is resolved.
    Deny,
}

impl From<bool> for Authorization {
    fn from(allowed: bool) -> Self {
        if allowed { Self::Allow } else { Self::Deny }
    }
}

/// The host's side of a resource. Both callbacks run with the call's deadline (2 s); they must
/// check the actor's rights themselves (`authorize`), never trust the input for identity.
pub trait ResourceHandler<H>: Send + Sync {
    /// Whether the actor may read this input. An error drops the panel, like a denial.
    fn authorize<'a>(
        &'a self,
        call: &'a ResourceCall<'a, H>,
    ) -> BoxFuture<'a, Result<Authorization, HostError>>;

    /// The value (an object valid against the output schema), or `None` when not found.
    fn resolve<'a>(
        &'a self,
        call: &'a ResourceCall<'a, H>,
    ) -> BoxFuture<'a, Result<Option<Value>, HostError>>;
}
