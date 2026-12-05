//! What tenants did and what was decided for them, for one application: publish policy
//! decisions (published automatically, sent to review, refused by the policy; approved or
//! refused by a person), tenant requests from before publish policies, installation changes the
//! provider's team made, and requests that went out of date. Newest first, optionally filtered.
//! Read-only: every entry comes from existing records.

use std::collections::{BTreeMap, BTreeSet};

use laravel::str::Uuid;
use laravel::time::Timestamp;
use serde::Serialize;

use crate::actions::access::Member;
use crate::actions::console_decisions::{self, DecisionRow};
use crate::actions::console_reviews::TenantRef;
use crate::actions::environments;
use crate::models::{
    Ability, Artifact, DecisionActor, DecisionOutcome, Environment, ExternalTenant, Feature, HostApplication,
    Installation, InstallationRevision, PublicationDecision, PublicationKind, PublicationRequest, PublicationState,
    User,
};
use crate::support::errors::OrNotFound;

/// Narrows the feed; every member is optional. `outcome` and `decided_by` keep only decisions.
#[derive(Debug, Default, Clone)]
pub struct Filters {
    /// External tenant id (in any environment).
    pub tenant: Option<String>,
    /// Feature slug.
    pub feature: Option<String>,
    /// `permit`, `review` or `deny`.
    pub outcome: Option<DecisionOutcome>,
    /// `policy` or `provider`.
    pub decided_by: Option<DecisionActor>,
}

impl Filters {
    const fn decisions_only(&self) -> bool {
        self.outcome.is_some() || self.decided_by.is_some()
    }
}

/// Something a tenant's installation went through, a request a tenant made, or a decision.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ActivityEntry {
    /// From decisions: `auto_published`, `requested` (sent to review), `auto_refused`,
    /// `approved`, `refused`. Otherwise: `published`, `installed`, `updated`, `turned_off`,
    /// `rolled_back`, `restored` (by the tenant), `requested`, `refused`, `stale`.
    pub kind: &'static str,
    pub environment: String,
    pub tenant: TenantRef,
    pub feature: String,
    pub version: Option<String>,
    /// A publish or a restore (requests and decisions only).
    pub request_kind: Option<PublicationKind>,
    pub request: Option<Uuid>,
    /// The decision behind the entry; its page explains it.
    pub decision: Option<DecisionRow>,
    /// Who decided (refusals by a person), or the reason given.
    pub actor: Option<String>,
    pub reason: Option<String>,
    pub at: Timestamp,
}

/// Tenants and features the feed can be filtered by.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FilterOptions {
    pub tenants: Vec<TenantRef>,
    pub features: Vec<String>,
}

fn ids(environments: &[Environment]) -> Vec<Uuid> {
    environments.iter().map(|environment| environment.id).collect()
}

fn name_of(environments: &[Environment], id: Uuid) -> String {
    environments
        .iter()
        .find(|environment| environment.id == id)
        .map(|environment| environment.name.clone())
        .unwrap_or_default()
}

/// What the filters can name in `application`.
pub async fn options(member: &Member, application: &HostApplication) -> laravel::Result<FilterOptions> {
    member.authorize(Ability::View)?;
    let environment_list = environments::list(application).await?;
    let mut tenants: BTreeMap<String, TenantRef> = BTreeMap::new();
    if !environment_list.is_empty() {
        for tenant in ExternalTenant::query()
            .filter(ExternalTenant::environment_id.is_in(ids(&environment_list)))
            .get()
            .await?
        {
            let entry = tenants
                .entry(tenant.external_id.clone())
                .or_insert_with(|| TenantRef::from(&tenant));
            if entry.name.is_none() {
                entry.name.clone_from(&tenant.name);
            }
        }
    }
    let mut features: Vec<String> = Feature::query()
        .filter(Feature::application_id.eq(application.id))
        .get()
        .await?
        .into_iter()
        .map(|feature| feature.slug)
        .collect();
    features.sort();
    Ok(FilterOptions {
        tenants: tenants.into_values().collect(),
        features,
    })
}

/// The tenant and feature ids the filters name; `None` when a filter names nothing (no entries).
struct Scope {
    tenants: Option<BTreeSet<Uuid>>,
    feature: Option<Uuid>,
}

async fn scope(
    application: &HostApplication,
    environment_list: &[Environment],
    filters: &Filters,
) -> laravel::Result<Option<Scope>> {
    let tenants = match &filters.tenant {
        Some(external) => {
            let found: BTreeSet<Uuid> = ExternalTenant::query()
                .filter(
                    ExternalTenant::environment_id.is_in(ids(environment_list))
                        & ExternalTenant::external_id.eq(external.as_str()),
                )
                .get()
                .await?
                .into_iter()
                .map(|tenant| tenant.id)
                .collect();
            if found.is_empty() {
                return Ok(None);
            }
            Some(found)
        }
        None => None,
    };
    let feature = match &filters.feature {
        Some(slug) => {
            let Some(feature) = Feature::query()
                .filter(Feature::application_id.eq(application.id) & Feature::slug.eq(slug.as_str()))
                .first()
                .await?
            else {
                return Ok(None);
            };
            Some(feature.id)
        }
        None => None,
    };
    Ok(Some(Scope { tenants, feature }))
}

impl Scope {
    fn admits(&self, tenant: Uuid, feature: Uuid) -> bool {
        self.tenants.as_ref().is_none_or(|ids| ids.contains(&tenant)) && self.feature.is_none_or(|id| id == feature)
    }
}

/// What tenants' installations went through lately in `application`, newest first.
pub async fn activity(
    member: &Member,
    application: &HostApplication,
    filters: &Filters,
    limit: usize,
) -> laravel::Result<Vec<ActivityEntry>> {
    member.authorize(Ability::View)?;
    let environment_list = environments::list(application).await?;
    if environment_list.is_empty() {
        return Ok(Vec::new());
    }
    let Some(scope) = scope(application, &environment_list, filters).await? else {
        return Ok(Vec::new());
    };
    // Searched a little wider than shown, since filters and merging drop some.
    let searched = u64::try_from(limit.saturating_mul(2))?;

    let mut entries = decision_entries(&environment_list, &scope, filters, searched).await?;
    let decided: BTreeSet<Uuid> = decided_requests(&environment_list).await?;
    if !filters.decisions_only() {
        entries.extend(revision_entries(application, &environment_list, &scope, &decided, searched).await?);
        entries.extend(request_entries(&environment_list, &scope, &decided, searched).await?);
    }
    entries.sort_by_key(|entry| std::cmp::Reverse(entry.at));
    entries.truncate(limit);
    Ok(entries)
}

async fn decision_entries(
    environment_list: &[Environment],
    scope: &Scope,
    filters: &Filters,
    searched: u64,
) -> laravel::Result<Vec<ActivityEntry>> {
    let mut query =
        PublicationDecision::query().filter(PublicationDecision::environment_id.is_in(ids(environment_list)));
    if let Some(tenants) = &scope.tenants {
        query = query.filter(PublicationDecision::tenant_id.is_in(tenants.iter().copied().collect::<Vec<_>>()));
    }
    if let Some(feature) = scope.feature {
        query = query.filter(PublicationDecision::feature_id.eq(feature));
    }
    if let Some(outcome) = filters.outcome {
        query = query.filter(PublicationDecision::outcome.eq(outcome));
    }
    if let Some(actor) = filters.decided_by {
        query = query.filter(PublicationDecision::actor_kind.eq(actor));
    }
    let decisions = query
        .order_by(PublicationDecision::created_at.desc())
        .order_by(PublicationDecision::id.desc())
        .limit(searched)
        .get()
        .await?;
    let names = console_decisions::Names::of(&decisions).await?;
    Ok(decisions
        .iter()
        .filter_map(|decision| {
            let row = names.row(decision, &name_of(environment_list, decision.environment_id))?;
            let kind = match (decision.actor_kind, decision.outcome) {
                (DecisionActor::Policy, DecisionOutcome::Permit) => "auto_published",
                (DecisionActor::Policy, DecisionOutcome::Review) => "requested",
                (DecisionActor::Policy, DecisionOutcome::Deny) => "auto_refused",
                (DecisionActor::User, DecisionOutcome::Deny) => "refused",
                (DecisionActor::User, _) => "approved",
            };
            Some(ActivityEntry {
                kind,
                environment: row.environment.clone(),
                tenant: row.tenant.clone(),
                feature: row.feature.clone(),
                version: Some(row.version.clone()),
                request_kind: Some(decision.kind),
                request: decision.publication_request_id,
                actor: row.actor.clone(),
                reason: row.refusal.clone(),
                at: decision.created_at,
                decision: Some(row),
            })
        })
        .collect())
}

/// Requests with a recorded decision: their story is told by the decisions.
async fn decided_requests(environment_list: &[Environment]) -> laravel::Result<BTreeSet<Uuid>> {
    Ok(PublicationDecision::query()
        .filter(
            PublicationDecision::environment_id.is_in(ids(environment_list))
                & PublicationDecision::publication_request_id.is_not_null(),
        )
        .get()
        .await?
        .into_iter()
        .filter_map(|decision| decision.publication_request_id)
        .collect())
}

async fn revision_entries(
    application: &HostApplication,
    environment_list: &[Environment],
    scope: &Scope,
    decided: &BTreeSet<Uuid>,
    searched: u64,
) -> laravel::Result<Vec<ActivityEntry>> {
    let installations: BTreeMap<Uuid, Installation> = Installation::query()
        .filter(Installation::environment_id.is_in(ids(environment_list)))
        .get()
        .await?
        .into_iter()
        .filter(|installation| scope.admits(installation.tenant_id, installation.feature_id))
        .map(|installation| (installation.id, installation))
        .collect();
    if installations.is_empty() {
        return Ok(Vec::new());
    }
    let revisions = InstallationRevision::query()
        .filter(InstallationRevision::installation_id.is_in(installations.keys().copied().collect::<Vec<_>>()))
        .order_by(InstallationRevision::id.desc())
        .limit(searched)
        .get()
        .await?;
    let tenants = tenants(
        installations
            .values()
            .map(|installation| installation.tenant_id)
            .collect(),
    )
    .await?;
    let features: BTreeMap<Uuid, String> = Feature::query()
        .filter(Feature::application_id.eq(application.id))
        .get()
        .await?
        .into_iter()
        .map(|feature| (feature.id, feature.slug))
        .collect();
    let mut versions: BTreeMap<Uuid, String> = BTreeMap::new();
    let mut entries = Vec::new();
    for revision in &revisions {
        if revision
            .publication_request_id
            .is_some_and(|request| decided.contains(&request))
        {
            continue;
        }
        let (Some(installation), Some(tenant)) = (
            installations.get(&revision.installation_id),
            installations
                .get(&revision.installation_id)
                .and_then(|installation| tenants.get(&installation.tenant_id)),
        ) else {
            continue;
        };
        if !versions.contains_key(&revision.artifact_id) {
            let artifact = Artifact::find(revision.artifact_id).await?.or_not_found()?;
            versions.insert(artifact.id, artifact.version);
        }
        let kind = match (revision.cause.as_str(), revision.publication_request_id) {
            ("studio.rolled_back", _) => "restored",
            (_, Some(_)) => "published",
            ("installation.created", _) => "installed",
            ("installation.disabled", _) => "turned_off",
            ("installation.rolled_back", _) => "rolled_back",
            _ => "updated",
        };
        entries.push(ActivityEntry {
            kind,
            environment: name_of(environment_list, installation.environment_id),
            tenant: TenantRef::from(tenant),
            feature: features.get(&installation.feature_id).cloned().unwrap_or_default(),
            version: versions.get(&revision.artifact_id).cloned(),
            request_kind: None,
            request: revision.publication_request_id,
            decision: None,
            actor: None,
            reason: None,
            at: revision.created_at,
        });
    }
    Ok(entries)
}

async fn request_entries(
    environment_list: &[Environment],
    scope: &Scope,
    decided: &BTreeSet<Uuid>,
    searched: u64,
) -> laravel::Result<Vec<ActivityEntry>> {
    let requests: Vec<PublicationRequest> = PublicationRequest::query()
        .filter(PublicationRequest::environment_id.is_in(ids(environment_list)))
        .order_by(PublicationRequest::updated_at.desc())
        .limit(searched)
        .get()
        .await?
        .into_iter()
        .filter(|request| scope.admits(request.tenant_id, request.feature_id))
        .collect();
    let tenants = tenants(requests.iter().map(|request| request.tenant_id).collect()).await?;
    let decider_ids: Vec<i64> = requests.iter().filter_map(|request| request.decided_by).collect();
    let deciders: BTreeMap<i64, String> = if decider_ids.is_empty() {
        BTreeMap::new()
    } else {
        User::query()
            .filter(User::id.is_in(decider_ids))
            .get()
            .await?
            .into_iter()
            .map(|user| (user.id, user.name))
            .collect()
    };
    let mut entries = Vec::new();
    for request in &requests {
        let Some(tenant) = tenants.get(&request.tenant_id) else {
            continue;
        };
        let has_decisions = decided.contains(&request.id);
        let mut entry = |kind: &'static str, at: Timestamp, actor: Option<String>, reason: Option<String>| {
            entries.push(ActivityEntry {
                kind,
                environment: name_of(environment_list, request.environment_id),
                tenant: TenantRef::from(tenant),
                feature: request.binding["feature"].as_str().unwrap_or_default().to_owned(),
                version: request.binding["version"].as_str().map(str::to_owned),
                request_kind: Some(request.kind),
                request: Some(request.id),
                decision: None,
                actor,
                reason,
                at,
            });
        };
        if request.kind == PublicationKind::Publish && !has_decisions {
            entry("requested", request.created_at, None, None);
        }
        let decided_at = request.decided_at.unwrap_or(request.updated_at);
        match request.state {
            PublicationState::Refused if !has_decisions => entry(
                "refused",
                decided_at,
                request.decided_by.and_then(|id| deciders.get(&id).cloned()),
                request.decision_reason.clone(),
            ),
            PublicationState::Stale => entry("stale", decided_at, None, request.decision_reason.clone()),
            _ => {}
        }
    }
    Ok(entries)
}

async fn tenants(ids: BTreeSet<Uuid>) -> laravel::Result<BTreeMap<Uuid, ExternalTenant>> {
    if ids.is_empty() {
        return Ok(BTreeMap::new());
    }
    Ok(ExternalTenant::query()
        .filter(ExternalTenant::id.is_in(ids.into_iter().collect::<Vec<_>>()))
        .get()
        .await?
        .into_iter()
        .map(|tenant| (tenant.id, tenant))
        .collect())
}
