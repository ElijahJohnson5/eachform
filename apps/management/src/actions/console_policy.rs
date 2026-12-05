//! The Console's publish policy page (ADR-0027): the environment's current policy and its
//! revisions with who wrote them, the presets a provider starts from, the actions the registered
//! capability catalog lets tenants author (each one a "Tenants can use without review" switch),
//! the tenants a scope can name, and whether automatic publishing can work at all: without a
//! catalog of the active contract no change facts can be derived, so every request waits for
//! review whatever the policy says. Read-only: saving goes through `publish_policies::put`.

use std::collections::BTreeMap;

use eachform_protocol::{Outcome, PublishPolicy};
use laravel::time::Timestamp;
use serde::Serialize;
use serde_json::Value;

use crate::actions::access::Member;
use crate::actions::console_reviews::TenantRef;
use crate::actions::decision_log::Simulation;
use crate::actions::publish_policies::{self, CurrentPolicy};
use crate::actions::{catalogs, contracts, environments};
use crate::models::{
    Artifact, DecisionOutcome, Environment, ExternalTenant, Feature, PublicationDecision, PublicationKind, User,
};
use crate::support::errors::OrNotFound;

/// An action tenants may use in what they author, from the registered catalog.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AuthorableAction {
    pub name: String,
    pub description: String,
    pub meaning: Option<String>,
    pub permissions: Vec<String>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CatalogRef {
    pub digest: String,
    pub registered_at: Timestamp,
}

/// Whether the policy can decide anything automatically in this environment.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Readiness {
    /// The active contract's digest; `None` before the app uploaded one.
    pub contract: Option<String>,
    /// The newest catalog registered for the active contract.
    pub catalog: Option<CatalogRef>,
    /// The current policy permits some changes (so a missing catalog keeps it from working).
    pub permits: bool,
}

impl Readiness {
    /// The policy would publish something automatically, but no change facts can be derived.
    pub const fn blocked(&self) -> bool {
        self.permits && self.contract.is_some() && self.catalog.is_none()
    }
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RevisionView {
    pub revision: i64,
    pub digest: String,
    pub preset: String,
    /// Who saved it; `None` for the revision every environment starts with.
    pub author: Option<String>,
    pub created_at: Timestamp,
    pub policy: Value,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PolicyPage {
    /// The current policy (`publish_policies::view`).
    pub current: Value,
    pub presets: BTreeMap<&'static str, PublishPolicy>,
    pub actions: Vec<AuthorableAction>,
    pub tenants: Vec<TenantRef>,
    pub readiness: Readiness,
    /// Newest first.
    pub revisions: Vec<RevisionView>,
    /// Automatic decisions recorded so far: what a simulation can replay (at most 50).
    pub decisions: u64,
}

/// Whether `policy` permits anything: a rule or the default.
pub fn permits(policy: &PublishPolicy) -> bool {
    policy.default == Outcome::Permit || policy.rules.iter().any(|rule| rule.then == Outcome::Permit)
}

/// Whether automatic publishing can work in `environment` under `current`.
pub async fn readiness(environment: &Environment, current: &CurrentPolicy) -> laravel::Result<Readiness> {
    let contract = contracts::active(environment).await?.map(|contract| contract.digest);
    let catalog = match &contract {
        Some(digest) => catalogs::latest_for_contract(environment, digest)
            .await?
            .map(|catalog| CatalogRef {
                digest: catalog.digest,
                registered_at: catalog.created_at,
            }),
        None => None,
    };
    Ok(Readiness {
        contract,
        catalog,
        permits: permits(&current.policy),
    })
}

/// The actions the catalog lets tenants author, by name.
async fn authorable_actions(
    environment: &Environment,
    readiness: &Readiness,
) -> laravel::Result<Vec<AuthorableAction>> {
    let Some(catalog) = &readiness.catalog else {
        return Ok(Vec::new());
    };
    let Some(snapshot) = catalogs::find(environment, &catalog.digest).await? else {
        return Ok(Vec::new());
    };
    let text = |value: &Value| value.as_str().map(str::to_owned);
    let mut actions: Vec<AuthorableAction> = snapshot.catalog["capabilities"]
        .as_object()
        .into_iter()
        .flatten()
        .map(|(_, capability)| capability)
        .filter(|capability| capability["kind"] == "action" && capability["authorable"] == true)
        .filter_map(|capability| {
            Some(AuthorableAction {
                name: text(&capability["name"])?,
                description: text(&capability["description"]).unwrap_or_default(),
                meaning: text(&capability["meaning"]),
                permissions: capability["permissions"]
                    .as_array()
                    .into_iter()
                    .flatten()
                    .filter_map(text)
                    .collect(),
            })
        })
        .collect();
    actions.sort_by(|a, b| a.name.cmp(&b.name));
    Ok(actions)
}

async fn user_names(ids: impl Iterator<Item = i64>) -> laravel::Result<BTreeMap<i64, String>> {
    let ids: Vec<i64> = ids.collect();
    if ids.is_empty() {
        return Ok(BTreeMap::new());
    }
    Ok(User::query()
        .filter(User::id.is_in(ids))
        .get()
        .await?
        .into_iter()
        .map(|user| (user.id, user.name))
        .collect())
}

/// Everything the policy page shows for the member's environment (any member may read it;
/// another organization's or application's environment is not found).
pub async fn page(member: &Member, app: &str, environment_name: &str) -> laravel::Result<(Environment, PolicyPage)> {
    let (environment, current) = publish_policies::show(member, app, environment_name).await?;
    let history = publish_policies::history(member, app, environment_name).await?;
    let readiness = readiness(&environment, &current).await?;
    let actions = authorable_actions(&environment, &readiness).await?;
    let names = user_names(history.iter().filter_map(|revision| revision.authored_by)).await?;
    let presets = ["review-everything", "recommended", "open"]
        .into_iter()
        .filter_map(|name| Some((name, eachform_protocol::policy_preset(name)?)))
        .collect();
    let tenants = environments::tenants(&environment)
        .await?
        .iter()
        .map(TenantRef::from)
        .collect();
    let decisions = PublicationDecision::query()
        .filter(
            PublicationDecision::environment_id.eq(environment.id)
                & PublicationDecision::actor_kind.eq(crate::models::DecisionActor::Policy),
        )
        .count()
        .await?;
    let page = PolicyPage {
        current: publish_policies::view(&environment, &current)?,
        presets,
        actions,
        tenants,
        readiness,
        revisions: history
            .into_iter()
            .map(|revision| RevisionView {
                author: revision.authored_by.and_then(|id| names.get(&id).cloned()),
                revision: revision.revision,
                digest: revision.digest,
                preset: revision.preset,
                created_at: revision.created_at,
                policy: revision.policy,
            })
            .collect(),
        decisions,
    };
    Ok((environment, page))
}

/// A replayed decision whose outcome the draft would change, named for a sentence.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ChangedOutcome {
    pub decision: laravel::str::Uuid,
    pub request: Option<laravel::str::Uuid>,
    pub tenant: TenantRef,
    pub feature: String,
    pub version: String,
    pub kind: PublicationKind,
    pub recorded: DecisionOutcome,
    pub simulated: DecisionOutcome,
    pub at: Timestamp,
}

/// What the policy page shows of a simulation: the counts and the changed outcomes.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SimulationView {
    pub policy_digest: String,
    pub current_digest: String,
    pub considered: usize,
    pub permit: usize,
    pub review: usize,
    pub deny: usize,
    pub without_facts: usize,
    pub changed: Vec<ChangedOutcome>,
}

/// Names the decisions a simulation would change (tenant names, versions) for the page.
pub async fn simulation_view(environment: &Environment, simulation: Simulation) -> laravel::Result<SimulationView> {
    let mut changed = Vec::new();
    for replayed in simulation
        .decisions
        .iter()
        .filter(|replayed| replayed.recorded != replayed.simulated)
    {
        let decision = PublicationDecision::find(replayed.decision).await?.or_not_found()?;
        let tenant = ExternalTenant::find(decision.tenant_id).await?.or_not_found()?;
        let artifact = Artifact::find(decision.artifact_id).await?.or_not_found()?;
        let feature = Feature::find(decision.feature_id).await?.or_not_found()?;
        if tenant.environment_id != environment.id {
            continue;
        }
        changed.push(ChangedOutcome {
            decision: decision.id,
            request: decision.publication_request_id,
            tenant: TenantRef::from(&tenant),
            feature: feature.slug,
            version: artifact.version,
            kind: decision.kind,
            recorded: replayed.recorded,
            simulated: replayed.simulated,
            at: decision.created_at,
        });
    }
    Ok(SimulationView {
        policy_digest: simulation.policy_digest,
        current_digest: simulation.current_digest,
        considered: simulation.considered,
        permit: simulation.permit,
        review: simulation.review,
        deny: simulation.deny,
        without_facts: simulation.without_facts,
        changed,
    })
}
