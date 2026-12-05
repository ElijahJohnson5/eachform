//! The provider's view of publish policy decisions (ADR-0027): the activity feed and one
//! decision's details for the Console and CLI, and the simulation of a draft policy over the
//! change facts of the latest decisions ("Under this draft policy, the last 50 requests would
//! have been: 41 permitted, 7 review, 2 denied").

use eachform_protocol::{ChangeFacts, Outcome, PolicyInputs, evaluate_policy};
use laravel::str::Uuid;
use serde::Serialize;
use serde_json::{Value, json};

use crate::actions::access::Member;
use crate::actions::publish_policies;
use crate::models::{
    Ability, Artifact, DecisionActor, DecisionOutcome, Environment, ExternalTenant, Feature, PublicationDecision,
};
use crate::support::errors::{OrNotFound, RegistryError};
use crate::support::json;

/// How many of the latest policy decisions a simulation replays.
pub const SIMULATION_WINDOW: u64 = 50;

/// Filters of the decision feed; every one is optional.
#[derive(Debug, Default)]
pub struct Filters {
    /// External tenant id.
    pub tenant: Option<String>,
    /// Feature slug.
    pub feature: Option<String>,
    /// `permit`, `review` or `deny`.
    pub outcome: Option<String>,
    /// A rule id the decision matched.
    pub rule: Option<String>,
    /// `policy` (automatic) or `user` (a provider person).
    pub decided_by: Option<String>,
}

/// The environment's decisions, newest first (at most 100), filtered.
pub async fn list(
    member: &Member,
    app: &str,
    environment: &str,
    filters: &Filters,
) -> laravel::Result<(Environment, Vec<PublicationDecision>)> {
    member.authorize(Ability::View)?;
    let (_, environment) = member.environment(app, environment).await?;
    let mut query = PublicationDecision::query().filter(PublicationDecision::environment_id.eq(environment.id));
    if let Some(tenant) = &filters.tenant {
        let tenant = ExternalTenant::query()
            .filter(ExternalTenant::environment_id.eq(environment.id) & ExternalTenant::external_id.eq(tenant.as_str()))
            .first()
            .await?;
        let Some(tenant) = tenant else {
            return Ok((environment, Vec::new()));
        };
        query = query.filter(PublicationDecision::tenant_id.eq(tenant.id));
    }
    if let Some(slug) = &filters.feature {
        let feature = Feature::query()
            .filter(Feature::application_id.eq(environment.application_id) & Feature::slug.eq(slug.as_str()))
            .first()
            .await?;
        let Some(feature) = feature else {
            return Ok((environment, Vec::new()));
        };
        query = query.filter(PublicationDecision::feature_id.eq(feature.id));
    }
    if let Some(outcome) = &filters.outcome {
        let outcome: DecisionOutcome = json::from_value(json!(outcome))
            .map_err(|_| RegistryError::invalid("outcome must be permit, review or deny."))?;
        query = query.filter(PublicationDecision::outcome.eq(outcome));
    }
    if let Some(actor) = &filters.decided_by {
        let actor: DecisionActor =
            json::from_value(json!(actor)).map_err(|_| RegistryError::invalid("decidedBy must be policy or user."))?;
        query = query.filter(PublicationDecision::actor_kind.eq(actor));
    }
    let mut decisions = query
        .order_by(PublicationDecision::created_at.desc())
        .order_by(PublicationDecision::id.desc())
        .limit(if filters.rule.is_some() { 500 } else { 100 })
        .get()
        .await?;
    if let Some(rule) = &filters.rule {
        decisions.retain(|decision| {
            decision
                .rules
                .as_array()
                .is_some_and(|rules| rules.iter().any(|id| id == rule))
        });
        decisions.truncate(100);
    }
    Ok((environment, decisions))
}

/// One decision of the member's environment; 404 otherwise.
pub async fn find(member: &Member, app: &str, environment: &str, id: Uuid) -> laravel::Result<PublicationDecision> {
    member.authorize(Ability::View)?;
    let (_, environment) = member.environment(app, environment).await?;
    PublicationDecision::query()
        .filter(PublicationDecision::id.eq(id) & PublicationDecision::environment_id.eq(environment.id))
        .first()
        .await?
        .or_missing("decision")
}

/// A decision as the feed shows it; `detailed` adds the change facts and the full evaluation.
pub async fn view(decision: &PublicationDecision, detailed: bool) -> laravel::Result<Value> {
    let tenant = ExternalTenant::find(decision.tenant_id).await?.or_not_found()?;
    let feature = Feature::find(decision.feature_id).await?.or_not_found()?;
    let artifact = Artifact::find(decision.artifact_id).await?.or_not_found()?;
    let mut view = crate::actions::policy_decisions::summary_view(decision);
    view["tenant"] = json!(tenant.external_id);
    view["feature"] = json!(feature.slug);
    view["version"] = json!(artifact.version);
    view["artifactDigest"] = json!(artifact.digest);
    view["kind"] = json!(decision.kind);
    view["request"] = json!(decision.publication_request_id);
    view["bindingDigest"] = json!(decision.binding_digest);
    view["policyDigest"] = json!(decision.policy_digest);
    view["changeFactsDigest"] = json!(decision.change_facts_digest);
    view["factsUnavailable"] = json!(decision.facts_error);
    view["evidence"] = json!(decision.evidence);
    if detailed {
        view["changeFacts"] = json!(decision.change_facts);
        view["evaluation"] = decision.evaluation.clone();
        view["inputs"] = json!(decision.inputs);
    }
    Ok(view)
}

/// One replayed decision.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Replayed {
    pub decision: Uuid,
    pub request: Option<Uuid>,
    pub tenant: String,
    pub feature: String,
    pub recorded: DecisionOutcome,
    pub simulated: DecisionOutcome,
    pub rules: Vec<String>,
}

/// What a draft policy would have decided over the latest decisions.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Simulation {
    pub policy_digest: String,
    pub current_digest: String,
    pub considered: usize,
    pub permit: usize,
    pub review: usize,
    pub deny: usize,
    /// Decisions without change facts (they were reviewed because none could be derived).
    pub without_facts: usize,
    /// Decisions whose outcome would change.
    pub changed: usize,
    pub decisions: Vec<Replayed>,
}

/// `POST …/publish-policy/simulate`: evaluates the draft policy `bytes` over the change facts and
/// measured inputs of the environment's latest [`SIMULATION_WINDOW`] policy decisions. Nothing is
/// stored.
pub async fn simulate(member: &Member, app: &str, environment: &str, bytes: &[u8]) -> laravel::Result<Simulation> {
    member.authorize(Ability::View)?;
    let (_, environment) = member.environment(app, environment).await?;
    let draft = publish_policies::parse(bytes)?;
    let current = publish_policies::current(&environment).await?;
    let latest = PublicationDecision::query()
        .filter(
            PublicationDecision::environment_id.eq(environment.id)
                & PublicationDecision::actor_kind.eq(DecisionActor::Policy),
        )
        .order_by(PublicationDecision::created_at.desc())
        .order_by(PublicationDecision::id.desc())
        .limit(SIMULATION_WINDOW)
        .get()
        .await?;
    let mut simulation = Simulation {
        policy_digest: eachform_protocol::publish_policy_digest(&draft)
            .map_err(|error| RegistryError::conflict(error.to_string()))?,
        current_digest: current.digest,
        considered: latest.len(),
        permit: 0,
        review: 0,
        deny: 0,
        without_facts: 0,
        changed: 0,
        decisions: Vec::new(),
    };
    for decision in latest {
        let simulated = match (&decision.change_facts, &decision.inputs) {
            (Some(facts), Some(inputs)) => {
                let facts: ChangeFacts = json::from_value(facts.clone())?;
                let inputs: PolicyInputs = json::from_value(inputs.clone())?;
                evaluate_policy(&draft, &facts, &inputs)
            }
            _ => {
                simulation.without_facts += 1;
                simulation.review += 1;
                continue;
            }
        };
        match simulated.outcome {
            Outcome::Permit => simulation.permit += 1,
            Outcome::Review => simulation.review += 1,
            Outcome::Deny => simulation.deny += 1,
        }
        let outcome = DecisionOutcome::from(simulated.outcome);
        if outcome != decision.outcome {
            simulation.changed += 1;
        }
        let tenant = ExternalTenant::find(decision.tenant_id).await?.or_not_found()?;
        let feature = Feature::find(decision.feature_id).await?.or_not_found()?;
        simulation.decisions.push(Replayed {
            decision: decision.id,
            request: decision.publication_request_id,
            tenant: tenant.external_id,
            feature: feature.slug,
            recorded: decision.outcome,
            simulated: outcome,
            rules: simulated.rules,
        });
    }
    Ok(simulation)
}
