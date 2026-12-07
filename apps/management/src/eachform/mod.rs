//! The Console as an Eachform host (DF-7, plan §4.1, `docs/dogfood/console-host.md`): the
//! Console's contract, its resources and trusted context, and the SDK instance
//! (`eachform-server`) they make. Off unless `EACHFORM_CONSOLE_FEATURES` is on (D7). The HTTP
//! adapter is `http/handlers/eachform_host.rs`.

pub mod access;
pub mod action_audit;
pub mod context;
pub mod contract;
pub mod describe;
pub mod guards;
pub mod host;
pub mod layout;
pub mod notes;
pub mod resources;
pub mod schemas;
pub mod storage;
pub mod studio;
pub mod submit_audit;

use crate::actions::access::Member;
use crate::models::Organization;

/// The host object of a Console request: the member and their organization. Only the
/// Console's own resource handlers see it; the runtime sees the trusted context alone.
#[derive(Debug, Clone)]
pub struct ConsoleSession {
    pub member: Member,
    pub organization: Organization,
}
