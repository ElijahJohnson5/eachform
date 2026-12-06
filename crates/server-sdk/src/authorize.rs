//! The host's authorization of feature records and pages (ADR-0016): a slot's record rule, an
//! access class's rule and a page surface's rule. Each is asked with the trusted context and the
//! host's own session value; only [`Authorization::Allow`] allows, and an error, a missing rule
//! or a missed deadline refuses (fail closed).
//!
//! A plain closure `Fn(&Call) -> Result<Authorization, HostError>` is a rule; implement the trait
//! for one that needs to await.

use crate::context::TrustedContext;
use crate::effects::BoxFuture;
use crate::error::HostError;
use crate::resource::Authorization;

/// What a slot's record rule is asked for.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RecordAccess {
    Read,
    Write,
}

impl RecordAccess {
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Read => "read",
            Self::Write => "write",
        }
    }
}

/// One question to a slot's record rule: may this actor read or write this record?
#[derive(Debug)]
pub struct RecordCall<'a, H> {
    pub context: &'a TrustedContext,
    pub host: &'a H,
    pub feature: &'a str,
    pub collection: &'a str,
    pub id: &'a str,
    pub access: RecordAccess,
    pub slot: &'a str,
    pub trace_id: &'a str,
}

/// A slot's record rule (`SlotRecords::authorize`).
pub trait RecordAuthorizer<H>: Send + Sync {
    fn authorize<'a>(
        &'a self,
        call: &'a RecordCall<'a, H>,
    ) -> BoxFuture<'a, Result<Authorization, HostError>>;
}

impl<H: Sync, F> RecordAuthorizer<H> for F
where
    F: for<'x> Fn(&RecordCall<'x, H>) -> Result<Authorization, HostError> + Send + Sync,
{
    fn authorize<'a>(
        &'a self,
        call: &'a RecordCall<'a, H>,
    ) -> BoxFuture<'a, Result<Authorization, HostError>> {
        let answer = self(call);
        Box::pin(std::future::ready(answer))
    }
}

/// One question to an access class: may this actor perform `operation` on records anchored to
/// `anchor`? `anchor` is `None` for a list whose filter names no anchor; `record_id` is set for a
/// read or update of one record.
#[derive(Debug)]
pub struct AccessCall<'a, H> {
    pub context: &'a TrustedContext,
    pub host: &'a H,
    /// The page surface, region or slot the class belongs to.
    pub surface: &'a str,
    pub feature: &'a str,
    pub collection: &'a str,
    /// `read`, `list`, `create`, `update` or `transition`.
    pub operation: &'a str,
    pub anchor: Option<&'a str>,
    pub record_id: Option<&'a str>,
    pub trace_id: &'a str,
}

/// An access class's rule (`AccessClassOptions::authorize`).
pub trait AccessAuthorizer<H>: Send + Sync {
    fn authorize<'a>(
        &'a self,
        call: &'a AccessCall<'a, H>,
    ) -> BoxFuture<'a, Result<Authorization, HostError>>;
}

impl<H: Sync, F> AccessAuthorizer<H> for F
where
    F: for<'x> Fn(&AccessCall<'x, H>) -> Result<Authorization, HostError> + Send + Sync,
{
    fn authorize<'a>(
        &'a self,
        call: &'a AccessCall<'a, H>,
    ) -> BoxFuture<'a, Result<Authorization, HostError>> {
        let answer = self(call);
        Box::pin(std::future::ready(answer))
    }
}

/// What a page surface's rule is asked for.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PageOperation {
    /// List the page in navigation.
    Navigate,
    /// Render it (and submit its forms).
    Open,
}

impl PageOperation {
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Navigate => "navigate",
            Self::Open => "open",
        }
    }
}

/// One question to a page surface's rule: may this actor see this page?
#[derive(Debug)]
pub struct PageCall<'a, H> {
    pub context: &'a TrustedContext,
    pub host: &'a H,
    pub surface: &'a str,
    pub feature: &'a str,
    pub page: &'a str,
    pub slug: &'a str,
    pub operation: PageOperation,
    pub trace_id: &'a str,
}

/// A page surface's rule (`PageSurfaceOptions::authorize`).
pub trait PageAuthorizer<H>: Send + Sync {
    fn authorize<'a>(
        &'a self,
        call: &'a PageCall<'a, H>,
    ) -> BoxFuture<'a, Result<Authorization, HostError>>;
}

impl<H: Sync, F> PageAuthorizer<H> for F
where
    F: for<'x> Fn(&PageCall<'x, H>) -> Result<Authorization, HostError> + Send + Sync,
{
    fn authorize<'a>(
        &'a self,
        call: &'a PageCall<'a, H>,
    ) -> BoxFuture<'a, Result<Authorization, HostError>> {
        let answer = self(call);
        Box::pin(std::future::ready(answer))
    }
}
