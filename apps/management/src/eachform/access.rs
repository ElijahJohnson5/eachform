//! The Console's rules for feature pages and feature records (ADR-0016), asked by the SDK with
//! the trusted context and the member. Both only ever narrow what the member may already do.
//!
//! - **Pages** (`custom.page`): every member of the organization may list and open its feature
//!   pages; a page's audience narrows that to roles. The member was resolved from the session
//!   for this organization, so the tenant in the call is always theirs; the rule checks anyway.
//! - **Records** (access class `app-records`): records about one of the organization's
//!   applications, anchored by the record's `app` field. Every member reads and lists them;
//!   owners, engineers and publishers add and change them (viewers look). An application of
//!   another organization, or none, is refused; a list without an anchor is allowed only as a
//!   list (the SDK then checks each record's own anchor for `read`).

use eachform_server::{AccessAuthorizer, AccessCall, Authorization, BoxFuture, HostError, PageCall};

use crate::eachform::ConsoleSession;
use crate::models::HostApplication;

/// The roles that may write records (`create`, `update`): everyone but viewers.
pub const WRITERS: [&str; 3] = ["owner", "engineer", "publisher"];

/// The access class's name in the contract.
pub const APP_RECORDS: &str = "app-records";

fn allow(yes: bool) -> Authorization {
    if yes { Authorization::Allow } else { Authorization::Deny }
}

/// `custom.page`'s rule, for listing and opening alike.
pub fn page(call: &PageCall<'_, ConsoleSession>) -> Result<Authorization, HostError> {
    Ok(allow(call.context.tenant_id == call.host.organization.id.to_string()))
}

/// The `app-records` class's rule.
#[derive(Debug, Clone, Copy)]
pub struct AppRecords;

impl AccessAuthorizer<ConsoleSession> for AppRecords {
    fn authorize<'a>(
        &'a self,
        call: &'a AccessCall<'a, ConsoleSession>,
    ) -> BoxFuture<'a, Result<Authorization, HostError>> {
        Box::pin(async move {
            if call.context.tenant_id != call.host.organization.id.to_string() {
                return Ok(Authorization::Deny);
            }
            let Some(app) = call.anchor else {
                return Ok(allow(call.operation == "list"));
            };
            let found = HostApplication::query()
                .filter(HostApplication::organization_id.eq(call.host.organization.id) & HostApplication::slug.eq(app))
                .count()
                .await
                .map_err(|error| HostError::from(error.to_string()))?;
            Ok(allow(found == 1))
        })
    }
}
