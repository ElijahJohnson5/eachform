//! Change facts (ADR-0027): what publishing a built revision actually changes for one tenant.

mod types;

pub(crate) use types::check_change_facts;
pub use types::{
    AudienceChange, CHANGE_FACTS_VERSION, CapabilityUse, ChangeFacts, FACT_KINDS, Fact,
    GuardChange, PresentationChange, Reserved, RevisionRef, SchemaIssue,
};
