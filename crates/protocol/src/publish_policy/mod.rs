//! Publish policy (ADR-0027): the provider's rules over change facts that decide whether a
//! tenant publication goes live without a provider person (`permit`), waits for a review
//! (`review`) or is refused (`deny`).

mod types;

pub(crate) use types::check_publish_policy;
pub use types::{
    AllTenants, AutoPublish, FactKinds, MANDATORY_FLOORS, Outcome, PUBLISH_POLICY_VERSION,
    PolicyFloors, PolicyLimits, PolicyMatch, PolicyPreview, PolicyRule, PolicyTenants, Preset,
    PreviewData, PublishPolicy, Publishers,
};
