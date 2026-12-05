//! Publish policy (ADR-0027): the provider's rules over change facts that decide whether a
//! tenant publication goes live without a provider person (`permit`), waits for a review
//! (`review`) or is refused (`deny`).
//!
//! Rules (plan §6.3): for each fact but `limits`, the first matching rule decides; an unmatched
//! fact takes `default`; the decision is the strictest across facts. Floors, caps, tenant scope
//! and the automatic publication rate are applied afterwards and only make it stricter. The
//! floors cannot be loosened: the schema refuses a looser document, and the evaluator applies
//! [`MANDATORY_FLOORS`] whatever a document says.

mod evaluate;
mod presets;
mod reasons;
mod types;

use crate::canonical::digest_json;

pub use evaluate::{
    DecisionReason, FactDecision, PolicyDecision, PolicyInputs, evaluate_policy, matches,
};
pub use presets::{
    DEFAULT_LIMITS, NO_REVIEW_ACTIONS_RULE, open, preset, recommended, review_everything,
};
pub(crate) use types::check_publish_policy;
pub use types::{
    AllTenants, AutoPublish, FactKinds, MANDATORY_FLOORS, Outcome, PUBLISH_POLICY_VERSION,
    PolicyFloors, PolicyLimits, PolicyMatch, PolicyPreview, PolicyRule, PolicyTenants, Preset,
    PreviewData, PublishPolicy, Publishers,
};

/// The digest of a publish policy: sha256 of its RFC 8785 canonical JSON. Decisions cite it,
/// and the system actor of an automatic publication is `policy:<digest>`.
///
/// # Errors
///
/// When the document cannot be canonicalized (it always can).
pub fn publish_policy_digest(policy: &PublishPolicy) -> Result<String, crate::CanonicalizeError> {
    digest_json(policy).map(|digest| digest.as_str().to_owned())
}
