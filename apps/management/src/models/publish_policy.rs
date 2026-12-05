use laravel::model::model;
use laravel::prelude::*;
use laravel::str::Uuid;
use laravel::time::Timestamp;
use serde::{Deserialize, Serialize};

use crate::models::PublicationKind;

/// One immutable revision of an environment's publish policy (ADR-0027): the canonical
/// `publish-policy` document and its digest. The environment's current revision is the one
/// [`EnvironmentPublishPolicy`] points at.
#[model(table = "publish_policy_revisions")]
pub struct PublishPolicyRevision {
    pub id: Uuid,
    pub environment_id: Uuid,
    pub revision: i64,
    pub digest: String,
    pub preset: String,
    pub policy: serde_json::Value,
    pub authored_by: Option<i64>,
    pub created_at: Timestamp,
    pub updated_at: Timestamp,
}

/// The current publish policy revision of an environment.
#[model(table = "environment_publish_policies")]
pub struct EnvironmentPublishPolicy {
    #[key]
    pub environment_id: Uuid,
    pub revision_id: Uuid,
    pub created_at: Timestamp,
    pub updated_at: Timestamp,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, Enum)]
#[serde(rename_all = "snake_case")]
pub enum DecisionOutcome {
    Permit,
    Review,
    Deny,
}

impl From<eachform_protocol::Outcome> for DecisionOutcome {
    fn from(outcome: eachform_protocol::Outcome) -> Self {
        match outcome {
            eachform_protocol::Outcome::Permit => Self::Permit,
            eachform_protocol::Outcome::Review => Self::Review,
            eachform_protocol::Outcome::Deny => Self::Deny,
        }
    }
}

/// Who made a decision: the publish policy (`policy:<digest>`) or a provider person.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, Enum)]
#[serde(rename_all = "snake_case")]
pub enum DecisionActor {
    Policy,
    User,
}

/// One decision on a tenant publication (append-only): the policy digest it was made under, the
/// change facts it was made on (or why there were none), the outcome and the matching rules.
#[model(table = "publication_decisions")]
pub struct PublicationDecision {
    pub id: Uuid,
    pub environment_id: Uuid,
    pub tenant_id: Uuid,
    pub feature_id: Uuid,
    /// `None` for a denial, which creates no request.
    pub publication_request_id: Option<Uuid>,
    pub artifact_id: Uuid,
    pub kind: PublicationKind,
    pub binding_digest: Option<String>,
    pub policy_revision_id: Option<Uuid>,
    pub policy_digest: String,
    pub change_facts_digest: Option<String>,
    pub change_facts: Option<serde_json::Value>,
    /// The refusal code when change facts could not be derived (the decision is then a review).
    pub facts_error: Option<String>,
    /// What the control plane measured (`PolicyInputs`), for simulations.
    pub inputs: Option<serde_json::Value>,
    /// The evaluator's `PolicyDecision`, or the provider's decision.
    pub evaluation: serde_json::Value,
    pub outcome: DecisionOutcome,
    pub rules: serde_json::Value,
    pub actor_kind: DecisionActor,
    pub actor_id: String,
    pub decided_by: Option<i64>,
    /// For a provider decision or a restore: what it relied on (the review decision, a prior
    /// approval). Never a substitute for a check.
    pub evidence: Option<serde_json::Value>,
    pub created_at: Timestamp,
    pub updated_at: Timestamp,
}
