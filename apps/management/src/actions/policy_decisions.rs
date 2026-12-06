//! Publish policy decisions (ADR-0027): evaluating the environment's current policy over the
//! change facts of one tenant publication, and recording the decision (append-only).
//!
//! Callers hold the environment lock, so the policy revision read here is the one in force when
//! the decision commits (a policy change waits for the lock, or is read by it). When the change
//! facts cannot be derived (an unregistered catalog, for instance), the decision is `review`:
//! what the control plane cannot classify, a person decides. Nothing else is ever turned into a
//! decision; database and other errors propagate.

use eachform_protocol::{DecisionReason, Outcome, PolicyDecision, PolicyInputs, evaluate_policy};
use laravel::db;
use laravel::model::create;
use laravel::prelude::*;
use laravel::str::Uuid;
use serde_json::{Value, json};
use std::collections::BTreeMap;

use crate::actions::access::Member;
use crate::actions::change_facts::Derived;
use crate::actions::contracts;
use crate::actions::publish_policies::{self, CurrentPolicy};
use crate::models::{
    Artifact, DecisionActor, DecisionOutcome, Environment, ExternalTenant, Installation, PublicationDecision,
    PublicationKind,
};
use crate::support::errors::{OrNotFound, Refusal, RegistryError};
use crate::support::json;

/// Why there are no change facts: a refusal code and its message.
#[derive(Debug, Clone)]
pub struct FactsUnavailable {
    pub code: String,
    pub message: String,
}

/// The policy evaluated over one change, before it is recorded.
#[derive(Debug, Clone)]
pub struct Evaluation {
    pub policy: CurrentPolicy,
    pub facts: Result<Derived, FactsUnavailable>,
    pub inputs: PolicyInputs,
    pub decision: PolicyDecision,
}

impl Evaluation {
    pub const fn outcome(&self) -> Outcome {
        self.decision.outcome
    }

    /// The decision's reasons joined for a refusal or a status line.
    pub fn summary(&self) -> String {
        let messages: Vec<&str> = self
            .decision
            .reasons
            .iter()
            .map(|reason| reason.message.as_str())
            .collect();
        messages.join(" ")
    }

    /// The supported alternatives, if the facts allow any.
    pub fn alternatives(&self) -> Vec<String> {
        let mut out: Vec<String> = Vec::new();
        for alternative in self
            .decision
            .reasons
            .iter()
            .filter_map(|reason| reason.alternative.clone())
        {
            if !out.contains(&alternative) {
                out.push(alternative);
            }
        }
        out
    }
}

/// Turns a failed fact derivation into a reason for review; errors that are not refusals of
/// the derivation itself propagate.
pub fn facts_or_unavailable(derived: laravel::Result<Derived>) -> laravel::Result<Result<Derived, FactsUnavailable>> {
    match derived {
        Ok(derived) => Ok(Ok(derived)),
        Err(error) => {
            if let Some(refusal) = error.downcast_ref::<Refusal>() {
                return Ok(Err(FactsUnavailable {
                    code: refusal.code.to_owned(),
                    message: refusal.message.clone(),
                }));
            }
            if let Some(RegistryError::Conflict(message)) = error.downcast_ref::<RegistryError>() {
                return Ok(Err(FactsUnavailable {
                    code: "facts_underivable".to_owned(),
                    message: message.clone(),
                }));
            }
            Err(error)
        }
    }
}

/// What the control plane measures for the evaluator: the tenant's other features, its automatic
/// publications in the last hour, and whether the artifact carries a guard module.
pub async fn inputs(
    environment: &Environment,
    tenant: &ExternalTenant,
    feature_id: Uuid,
    artifact: &Artifact,
) -> laravel::Result<PolicyInputs> {
    let others = Installation::query()
        .filter(
            Installation::environment_id.eq(environment.id)
                & Installation::tenant_id.eq(tenant.id)
                & Installation::feature_id.ne(feature_id),
        )
        .get()
        .await?;
    let (mut pages, mut collections) = (0_u32, 0_u32);
    for installation in others {
        if let Some(installed) = Artifact::find(installation.artifact_id).await? {
            let count = installed.manifest["pages"].as_object().map_or(0, serde_json::Map::len);
            pages = pages.saturating_add(u32::try_from(count).unwrap_or(u32::MAX));
            let count = installed.collections.as_slice().len();
            collections = collections.saturating_add(u32::try_from(count).unwrap_or(u32::MAX));
        }
    }
    let since = laravel::now().minus(1.hours()).timestamp();
    let recent = PublicationDecision::query()
        .filter(
            PublicationDecision::environment_id.eq(environment.id)
                & PublicationDecision::tenant_id.eq(tenant.id)
                & PublicationDecision::actor_kind.eq(DecisionActor::Policy)
                & PublicationDecision::outcome.eq(DecisionOutcome::Permit)
                & PublicationDecision::created_at.ge(since),
        )
        .count()
        .await?;
    let logic = artifact.manifest["logic"]
        .as_object()
        .is_some_and(|logic| !logic.is_empty());
    Ok(PolicyInputs {
        tenant: tenant.external_id.clone(),
        other_pages: pages,
        other_collections: collections,
        auto_publishes_last_hour: u32::try_from(recent).unwrap_or(u32::MAX),
        guarded: logic || !artifact.hooks().as_slice().is_empty(),
        slots: slot_descriptions(environment).await?,
    })
}

/// The active contract's description of each slot, so a panel's reasons name the place as the
/// provider describes it ("the sidebar of the job details page") rather than by the slot's name.
async fn slot_descriptions(environment: &Environment) -> laravel::Result<BTreeMap<String, String>> {
    let Some(contract) = contracts::active(environment).await? else {
        return Ok(BTreeMap::new());
    };
    Ok(contract.bundle["slots"]
        .as_object()
        .into_iter()
        .flatten()
        .filter_map(|(slot, entry)| Some((slot.clone(), entry["description"].as_str()?.to_owned())))
        .collect())
}

/// The decision when there are no facts: review. The tenant sees a plain sentence; the cause
/// (`FactsUnavailable::code`, e.g. `catalog_unavailable`) is stored on the decision for the
/// provider and never shown to the tenant.
fn unavailable_decision() -> PolicyDecision {
    PolicyDecision {
        outcome: Outcome::Review,
        facts: Vec::new(),
        rules: Vec::new(),
        reasons: vec![DecisionReason {
            code: "facts.unavailable".to_owned(),
            outcome: Outcome::Review,
            message: "Your provider reviews this change before it goes live.".to_owned(),
            alternative: None,
            rule: None,
        }],
    }
}

/// Evaluates the environment's current policy over `facts`. Call under the environment lock.
pub async fn evaluate(
    environment: &Environment,
    tenant: &ExternalTenant,
    feature_id: Uuid,
    artifact: &Artifact,
    facts: Result<Derived, FactsUnavailable>,
) -> laravel::Result<Evaluation> {
    let policy = publish_policies::current(environment).await?;
    let inputs = inputs(environment, tenant, feature_id, artifact).await?;
    let decision = match &facts {
        Ok(derived) => {
            let typed: eachform_protocol::ChangeFacts = json::from_value(derived.document.clone())?;
            evaluate_policy(&policy.policy, &typed, &inputs)
        }
        Err(_) => unavailable_decision(),
    };
    Ok(Evaluation {
        policy,
        facts,
        inputs,
        decision,
    })
}

/// Refuses to carry out a permit for a guard-bearing artifact. The evaluator already raises any
/// guarded change to the guard floor; this keeps the install path from ever relying on that alone.
pub fn require_unguarded(evaluation: &Evaluation) -> laravel::Result<()> {
    if evaluation.inputs.guarded {
        return Err(RegistryError::conflict(
            "The publish policy never installs an artifact with guards; a provider must review it.",
        ));
    }
    Ok(())
}

/// The evaluation a provider decided on: the policy's recorded decision on the request (its
/// policy revision, facts, inputs and outcome), or, for a request older than publish policies,
/// the current policy with no facts (`legacy_request`).
pub async fn basis_of(environment: &Environment, review: Option<&PublicationDecision>) -> laravel::Result<Evaluation> {
    let Some(review) = review else {
        let unavailable = FactsUnavailable {
            code: "legacy_request".to_owned(),
            message: "The request predates publish policies.".to_owned(),
        };
        return Ok(Evaluation {
            policy: publish_policies::current(environment).await?,
            decision: unavailable_decision(),
            facts: Err(unavailable),
            inputs: PolicyInputs {
                tenant: String::new(),
                other_pages: 0,
                other_collections: 0,
                auto_publishes_last_hour: 0,
                guarded: false,
                slots: BTreeMap::new(),
            },
        });
    };
    let policy = match review.policy_revision_id {
        Some(id) => {
            let revision = crate::models::PublishPolicyRevision::find(id).await?.or_not_found()?;
            CurrentPolicy {
                policy: json::from_value(revision.policy.clone())?,
                digest: revision.digest.clone(),
                revision: Some(revision),
            }
        }
        None => {
            let policy = eachform_protocol::review_everything_policy();
            CurrentPolicy {
                digest: review.policy_digest.clone(),
                revision: None,
                policy,
            }
        }
    };
    let facts = match (&review.change_facts, &review.change_facts_digest) {
        (Some(document), Some(digest)) => Ok(Derived {
            document: document.clone(),
            digest: digest.clone(),
        }),
        _ => Err(FactsUnavailable {
            code: review
                .facts_error
                .clone()
                .unwrap_or_else(|| "facts_unavailable".to_owned()),
            message: String::new(),
        }),
    };
    Ok(Evaluation {
        policy,
        facts,
        inputs: json::from_value(review.inputs.clone().unwrap_or(Value::Null))?,
        decision: json::from_value(review.evaluation.clone())?,
    })
}

/// What a decision is about, besides the evaluation.
#[derive(Debug)]
pub struct Subject<'a> {
    pub environment: &'a Environment,
    pub tenant: &'a ExternalTenant,
    pub feature_id: Uuid,
    pub artifact_id: Uuid,
    pub kind: PublicationKind,
    pub request_id: Option<Uuid>,
    pub binding_digest: Option<&'a str>,
}

/// Who decided: the policy itself, or a provider person (with what they relied on).
#[derive(Debug)]
pub enum Decider<'a> {
    Policy,
    Provider(&'a Member),
}

/// Records a decision (append-only) and returns it.
pub async fn record(
    subject: &Subject<'_>,
    evaluation: &Evaluation,
    decider: Decider<'_>,
    outcome: Outcome,
    evidence: Option<Value>,
) -> laravel::Result<PublicationDecision> {
    let (facts_digest, facts_document, facts_error) = match &evaluation.facts {
        Ok(derived) => (Some(derived.digest.clone()), Some(derived.document.clone()), None),
        Err(unavailable) => (None, None, Some(unavailable.code.clone())),
    };
    let (actor_kind, actor_id, decided_by) = match decider {
        Decider::Policy => (
            DecisionActor::Policy,
            format!("policy:{}", evaluation.policy.digest),
            None,
        ),
        Decider::Provider(member) => (DecisionActor::User, member.actor().id, Some(member.user_id)),
    };
    create!(PublicationDecision {
        id: laravel::str::uuid7(),
        environment_id: subject.environment.id,
        tenant_id: subject.tenant.id,
        feature_id: subject.feature_id,
        publication_request_id: subject.request_id,
        artifact_id: subject.artifact_id,
        kind: subject.kind,
        binding_digest: subject.binding_digest.map(str::to_owned),
        policy_revision_id: evaluation.policy.revision.as_ref().map(|revision| revision.id),
        policy_digest: evaluation.policy.digest.as_str(),
        change_facts_digest: facts_digest,
        change_facts: facts_document,
        facts_error,
        inputs: Some(serde_json::to_value(&evaluation.inputs)?),
        evaluation: serde_json::to_value(&evaluation.decision)?,
        outcome: DecisionOutcome::from(outcome),
        rules: json!(evaluation.decision.rules),
        actor_kind,
        actor_id,
        decided_by,
        evidence,
    })
    .await
}

/// Records the policy's denial of a change, once: a retry of the same change (same tenant,
/// artifact, binding, policy and change facts) answers with the denial already recorded.
pub async fn record_denial(subject: &Subject<'_>, evaluation: &Evaluation) -> laravel::Result<PublicationDecision> {
    let environment_id = subject.environment.id;
    let tenant_id = subject.tenant.id;
    let artifact_id = subject.artifact_id;
    let binding = subject.binding_digest.map(str::to_owned);
    let policy = evaluation.policy.digest.as_str();
    let facts = evaluation.facts.as_ref().ok().map(|derived| derived.digest.clone());
    let earlier = db::query!(
        "SELECT id FROM publication_decisions
          WHERE environment_id = {environment_id} AND tenant_id = {tenant_id} AND artifact_id = {artifact_id}
            AND publication_request_id IS NULL AND actor_kind = 'policy' AND outcome = 'deny'
            AND binding_digest IS NOT DISTINCT FROM {binding} AND policy_digest = {policy}
            AND change_facts_digest IS NOT DISTINCT FROM {facts}
          ORDER BY created_at DESC LIMIT 1"
    )
    .select_one()
    .await?;
    if let Some(row) = earlier {
        return PublicationDecision::find(row.try_get::<Uuid>("id")?)
            .await?
            .or_not_found();
    }
    record(subject, evaluation, Decider::Policy, Outcome::Deny, None).await
}

/// The newest decision on a request.
pub async fn latest_for_request(request_id: Uuid) -> laravel::Result<Option<PublicationDecision>> {
    PublicationDecision::query()
        .filter(PublicationDecision::publication_request_id.eq(request_id))
        .order_by(PublicationDecision::created_at.desc())
        .order_by(PublicationDecision::id.desc())
        .first()
        .await
}

/// The policy's decision on a request (the first one, made when it was asked for).
pub async fn policy_decision_for_request(request_id: Uuid) -> laravel::Result<Option<PublicationDecision>> {
    PublicationDecision::query()
        .filter(
            PublicationDecision::publication_request_id.eq(request_id)
                & PublicationDecision::actor_kind.eq(DecisionActor::Policy),
        )
        .order_by(PublicationDecision::created_at.desc())
        .order_by(PublicationDecision::id.desc())
        .first()
        .await
}

/// What Studio and the Console show of a decision: outcome, plain-language reasons and
/// alternatives, the rules that matched and who decided.
pub fn summary_view(decision: &PublicationDecision) -> Value {
    let evaluation: Option<PolicyDecision> = serde_json::from_value(decision.evaluation.clone()).ok();
    let reasons = evaluation
        .as_ref()
        .map(|evaluation| evaluation.reasons.clone())
        .unwrap_or_default();
    let mut alternatives: Vec<String> = Vec::new();
    for alternative in reasons.iter().filter_map(|reason| reason.alternative.clone()) {
        if !alternatives.contains(&alternative) {
            alternatives.push(alternative);
        }
    }
    json!({
        "id": decision.id,
        "outcome": decision.outcome,
        "decidedBy": match decision.actor_kind {
            DecisionActor::Policy => "policy",
            DecisionActor::User => "provider",
        },
        "actor": decision.actor_id,
        "rules": decision.rules,
        "reasons": reasons,
        "alternatives": alternatives,
        "decidedAt": decision.created_at,
    })
}
