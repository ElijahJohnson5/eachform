//! Publish policy decisions as the Console shows them (ADR-0027): who or what decided, the
//! outcome, the reasons in plain language (the ones the tenant saw), and, in detail, each change
//! fact with the rule or floor that decided it and the policy revision in force. Read-only views
//! over `publication_decisions`; the evaluator's own text (`summary`, `message`) is shown as is.

use std::collections::BTreeMap;

use eachform_protocol::PolicyDecision;
use laravel::str::Uuid;
use laravel::time::Timestamp;
use serde::Serialize;
use serde_json::Value;

use crate::actions::access::Member;
use crate::actions::console_reasons::{self, ReasonLine};
use crate::actions::console_reviews::TenantRef;
use crate::actions::decision_log;
use crate::models::{
    Artifact, DecisionActor, DecisionOutcome, Environment, ExternalTenant, Feature, PublicationDecision,
    PublicationKind, PublicationRequest, PublishPolicyRevision, User,
};
use crate::support::errors::OrNotFound;

/// One decision, for lists (activity, reviews) and as the head of its detail page.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DecisionRow {
    pub id: Uuid,
    pub environment: String,
    pub tenant: TenantRef,
    pub feature: String,
    pub version: String,
    pub kind: PublicationKind,
    pub outcome: DecisionOutcome,
    /// `policy` (automatic) or `provider` (a person on the provider's team).
    pub decided_by: &'static str,
    /// The provider person's name, for their decisions.
    pub actor: Option<String>,
    pub rules: Vec<String>,
    /// Why it was not permitted, as the tenant saw it (empty for a permit).
    pub reasons: Vec<String>,
    /// The same, for the provider: the parts and reasons that set the outcome (policy only).
    pub why: Vec<ReasonLine>,
    pub alternatives: Vec<String>,
    /// The reason a provider gave with a refusal.
    pub refusal: Option<String>,
    pub request: Option<Uuid>,
    pub at: Timestamp,
}

fn evaluation(decision: &PublicationDecision) -> Option<PolicyDecision> {
    serde_json::from_value(decision.evaluation.clone()).ok()
}

fn strings(value: &Value) -> Vec<String> {
    value
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|item| item.as_str().map(str::to_owned))
        .collect()
}

/// Names and versions for a batch of decisions, loaded once.
#[derive(Debug, Default)]
pub struct Names {
    tenants: BTreeMap<Uuid, ExternalTenant>,
    features: BTreeMap<Uuid, String>,
    versions: BTreeMap<Uuid, String>,
    users: BTreeMap<i64, String>,
}

impl Names {
    pub async fn of(decisions: &[PublicationDecision]) -> laravel::Result<Self> {
        if decisions.is_empty() {
            return Ok(Self::default());
        }
        let tenant_ids: Vec<Uuid> = decisions.iter().map(|decision| decision.tenant_id).collect();
        let feature_ids: Vec<Uuid> = decisions.iter().map(|decision| decision.feature_id).collect();
        let artifact_ids: Vec<Uuid> = decisions.iter().map(|decision| decision.artifact_id).collect();
        let user_ids: Vec<i64> = decisions.iter().filter_map(|decision| decision.decided_by).collect();
        Ok(Self {
            tenants: ExternalTenant::query()
                .filter(ExternalTenant::id.is_in(tenant_ids))
                .get()
                .await?
                .into_iter()
                .map(|tenant| (tenant.id, tenant))
                .collect(),
            features: Feature::query()
                .filter(Feature::id.is_in(feature_ids))
                .get()
                .await?
                .into_iter()
                .map(|feature| (feature.id, feature.slug))
                .collect(),
            versions: Artifact::query()
                .filter(Artifact::id.is_in(artifact_ids))
                .get()
                .await?
                .into_iter()
                .map(|artifact| (artifact.id, artifact.version))
                .collect(),
            users: if user_ids.is_empty() {
                BTreeMap::new()
            } else {
                User::query()
                    .filter(User::id.is_in(user_ids))
                    .get()
                    .await?
                    .into_iter()
                    .map(|user| (user.id, user.name))
                    .collect()
            },
        })
    }

    /// The decision as a row, or `None` when its tenant is gone.
    pub fn row(&self, decision: &PublicationDecision, environment: &str) -> Option<DecisionRow> {
        let tenant = self.tenants.get(&decision.tenant_id)?;
        // A person's decision carries the evaluation it was made on; its reasons are the
        // policy's, not theirs, so only the policy's own decisions show them.
        let (reasons, why) = match (decision.actor_kind, evaluation(decision)) {
            (DecisionActor::Policy, Some(evaluated)) => {
                let why = console_reasons::lines(&evaluated, decision.facts_error.as_deref());
                (evaluated.reasons, why)
            }
            _ => (Vec::new(), Vec::new()),
        };
        let mut alternatives: Vec<String> = Vec::new();
        for alternative in reasons.iter().filter_map(|reason| reason.alternative.clone()) {
            if !alternatives.contains(&alternative) {
                alternatives.push(alternative);
            }
        }
        let (decided_by, actor) = match decision.actor_kind {
            DecisionActor::Policy => ("policy", None),
            DecisionActor::User => (
                "provider",
                decision.decided_by.and_then(|id| self.users.get(&id).cloned()),
            ),
        };
        let refusal = decision
            .evidence
            .as_ref()
            .and_then(|evidence| evidence["reason"].as_str())
            .map(str::to_owned);
        Some(DecisionRow {
            id: decision.id,
            environment: environment.to_owned(),
            tenant: TenantRef::from(tenant),
            feature: self.features.get(&decision.feature_id).cloned().unwrap_or_default(),
            version: self.versions.get(&decision.artifact_id).cloned().unwrap_or_default(),
            kind: decision.kind,
            outcome: decision.outcome,
            decided_by,
            actor,
            rules: strings(&decision.rules),
            reasons: reasons.into_iter().map(|reason| reason.message).collect(),
            why,
            alternatives,
            refusal,
            request: decision.publication_request_id,
            at: decision.created_at,
        })
    }
}

/// One fact of the change and what decided it.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FactLine {
    pub fact: String,
    pub subject: String,
    pub summary: String,
    pub outcome: eachform_protocol::Outcome,
    pub rule: Option<String>,
    pub floor: Option<String>,
}

/// The policy revision a decision was made under.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PolicyRef {
    /// `None` for the built-in Review everything (an environment never seeded).
    pub revision: Option<i64>,
    pub preset: Option<String>,
    pub digest: String,
}

/// The policy's reading of a change: why it went live, waits or was refused.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PolicyReading {
    pub decision: DecisionRow,
    pub facts: Vec<FactLine>,
    /// Why it was sent to review or refused, for the provider (empty when it published).
    pub reasons: Vec<ReasonLine>,
    pub policy: PolicyRef,
    /// Why no facts could be derived (the change then waits for review), as a code.
    pub facts_unavailable: Option<String>,
}

async fn policy_ref(decision: &PublicationDecision) -> laravel::Result<PolicyRef> {
    let revision = match decision.policy_revision_id {
        Some(id) => PublishPolicyRevision::find(id).await?,
        None => None,
    };
    Ok(PolicyRef {
        revision: revision.as_ref().map(|revision| revision.revision),
        preset: revision.map(|revision| revision.preset),
        digest: decision.policy_digest.clone(),
    })
}

async fn reading(decision: &PublicationDecision, environment: &str) -> laravel::Result<Option<PolicyReading>> {
    let names = Names::of(std::slice::from_ref(decision)).await?;
    let Some(row) = names.row(decision, environment) else {
        return Ok(None);
    };
    let evaluated = evaluation(decision);
    let reasons = evaluated
        .as_ref()
        .map(|evaluated| console_reasons::lines(evaluated, decision.facts_error.as_deref()))
        .unwrap_or_default();
    let facts = evaluated
        .map(|evaluated| {
            evaluated
                .facts
                .into_iter()
                .map(|fact| FactLine {
                    fact: fact.fact,
                    subject: fact.subject,
                    summary: fact.summary,
                    outcome: fact.outcome,
                    rule: fact.rule,
                    floor: fact.floor,
                })
                .collect()
        })
        .unwrap_or_default();
    Ok(Some(PolicyReading {
        decision: row,
        facts,
        reasons,
        policy: policy_ref(decision).await?,
        facts_unavailable: decision.facts_error.clone(),
    }))
}

/// The policy's decision on a request (made when the tenant asked), for the review page.
pub async fn policy_reading(request: &PublicationRequest, environment: &str) -> laravel::Result<Option<PolicyReading>> {
    let decision = PublicationDecision::query()
        .filter(
            PublicationDecision::publication_request_id.eq(request.id)
                & PublicationDecision::actor_kind.eq(DecisionActor::Policy),
        )
        .order_by(PublicationDecision::created_at.asc())
        .order_by(PublicationDecision::id.asc())
        .first()
        .await?;
    match decision {
        Some(decision) => reading(&decision, environment).await,
        None => Ok(None),
    }
}

/// The region layouts a request changes (ADR-0031): the `region.replace` facts of the policy's
/// decision when the tenant asked (rows of labelled cards and content, hidden cards), for the
/// review page to describe and sketch. Empty without a policy decision or facts.
pub async fn region_facts(request: &PublicationRequest) -> laravel::Result<Vec<Value>> {
    facts_of(request, &["region.replace"]).await
}

/// The menus a request arranges (ADR-0041): the `navigation.arrange` facts (the menu before and
/// after as sketches, renamed and hidden links) and `navigation.hide` facts (host entries newly
/// hidden) of the policy's decision, for the review page to describe and sketch.
pub async fn menu_facts(request: &PublicationRequest) -> laravel::Result<Vec<Value>> {
    facts_of(request, &["navigation.arrange", "navigation.hide"]).await
}

/// The facts of `kinds` in the policy's decision when the tenant asked.
async fn facts_of(request: &PublicationRequest, kinds: &[&str]) -> laravel::Result<Vec<Value>> {
    let decision = PublicationDecision::query()
        .filter(
            PublicationDecision::publication_request_id.eq(request.id)
                & PublicationDecision::actor_kind.eq(DecisionActor::Policy),
        )
        .order_by(PublicationDecision::created_at.asc())
        .order_by(PublicationDecision::id.asc())
        .first()
        .await?;
    Ok(decision
        .and_then(|decision| decision.change_facts)
        .and_then(|facts| facts["facts"].as_array().cloned())
        .unwrap_or_default()
        .into_iter()
        .filter(|fact| fact["fact"].as_str().is_some_and(|kind| kinds.contains(&kind)))
        .collect())
}

/// Who decided each of `requests` last: `policy` or `provider`.
pub async fn deciders(requests: &[Uuid]) -> laravel::Result<BTreeMap<Uuid, &'static str>> {
    if requests.is_empty() {
        return Ok(BTreeMap::new());
    }
    let decisions = PublicationDecision::query()
        .filter(PublicationDecision::publication_request_id.is_in(requests.to_vec()))
        .order_by(PublicationDecision::created_at.asc())
        .order_by(PublicationDecision::id.asc())
        .get()
        .await?;
    let mut out = BTreeMap::new();
    for decision in decisions {
        if let Some(request) = decision.publication_request_id {
            let by = match (decision.actor_kind, decision.outcome) {
                // The policy's review is not a decision on the request; the provider's is.
                (DecisionActor::Policy, DecisionOutcome::Review) => continue,
                (DecisionActor::Policy, _) => "policy",
                (DecisionActor::User, _) => "provider",
            };
            out.insert(request, by);
        }
    }
    Ok(out)
}

/// Why the policy sent each of `requests` to review (empty for none).
pub async fn review_reasons(requests: &[Uuid]) -> laravel::Result<BTreeMap<Uuid, Vec<ReasonLine>>> {
    if requests.is_empty() {
        return Ok(BTreeMap::new());
    }
    let decisions = PublicationDecision::query()
        .filter(
            PublicationDecision::publication_request_id.is_in(requests.to_vec())
                & PublicationDecision::actor_kind.eq(DecisionActor::Policy)
                & PublicationDecision::outcome.eq(DecisionOutcome::Review),
        )
        .get()
        .await?;
    Ok(decisions
        .iter()
        .filter_map(|decision| {
            let evaluated = evaluation(decision)?;
            Some((
                decision.publication_request_id?,
                console_reasons::lines(&evaluated, decision.facts_error.as_deref()),
            ))
        })
        .collect())
}

/// The policy's denials (which queue nothing) in `environments`, newest first.
pub async fn denials(environments: &[Environment], limit: u64) -> laravel::Result<Vec<DecisionRow>> {
    if environments.is_empty() {
        return Ok(Vec::new());
    }
    let ids: Vec<Uuid> = environments.iter().map(|environment| environment.id).collect();
    let decisions = PublicationDecision::query()
        .filter(
            PublicationDecision::environment_id.is_in(ids)
                & PublicationDecision::publication_request_id.is_null()
                & PublicationDecision::outcome.eq(DecisionOutcome::Deny),
        )
        .order_by(PublicationDecision::created_at.desc())
        .order_by(PublicationDecision::id.desc())
        .limit(limit)
        .get()
        .await?;
    let names = Names::of(&decisions).await?;
    Ok(decisions
        .iter()
        .filter_map(|decision| {
            let environment = environments
                .iter()
                .find(|environment| environment.id == decision.environment_id)?;
            names.row(decision, &environment.name)
        })
        .collect())
}

/// One decision with everything it was made on.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DecisionDetail {
    pub reading: PolicyReading,
    /// Every decision on the same request, oldest first (the policy's review, then a person's).
    pub trail: Vec<DecisionRow>,
    pub artifact_digest: String,
    pub binding_digest: Option<String>,
    pub change_facts_digest: Option<String>,
    pub inputs: Option<Value>,
    pub evidence: Option<Value>,
}

/// A decision of the member's environment (another organization's, application's or
/// environment's id is not found).
pub async fn detail(member: &Member, app: &str, environment_name: &str, id: Uuid) -> laravel::Result<DecisionDetail> {
    let decision = decision_log::find(member, app, environment_name, id).await?;
    let reading = reading(&decision, environment_name).await?.or_not_found()?;
    let trail = match decision.publication_request_id {
        Some(request) => {
            let decisions = PublicationDecision::query()
                .filter(PublicationDecision::publication_request_id.eq(request))
                .order_by(PublicationDecision::created_at.asc())
                .order_by(PublicationDecision::id.asc())
                .get()
                .await?;
            let names = Names::of(&decisions).await?;
            decisions
                .iter()
                .filter_map(|decision| names.row(decision, environment_name))
                .collect()
        }
        None => vec![reading.decision.clone()],
    };
    let artifact = Artifact::find(decision.artifact_id).await?.or_not_found()?;
    Ok(DecisionDetail {
        reading,
        trail,
        artifact_digest: artifact.digest,
        binding_digest: decision.binding_digest,
        change_facts_digest: decision.change_facts_digest,
        inputs: decision.inputs,
        evidence: decision.evidence,
    })
}
