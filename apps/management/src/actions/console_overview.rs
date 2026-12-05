//! What the Console's overview asks a provider to look at, and what tenants did lately, for one
//! application. Read-only facts from existing records (publication requests, guard rollout
//! reports, builds, artifacts, runtime acknowledgements, installation history); the page phrases
//! them and links each to where the provider acts.

use std::collections::{BTreeMap, BTreeSet};

use laravel::str::Uuid;
use laravel::time::Timestamp;
use serde::Serialize;

use crate::actions::access::Member;
use crate::actions::console_reviews::TenantRef;
use crate::actions::{drafts, environments, snapshots};
use crate::models::{
    Ability, Artifact, BuildRun, BuildStatus, Environment, ExternalTenant, Feature, GuardRollout, HostApplication,
    Installation, InstallationRevision, PublicationKind, PublicationRequest, PublicationState, RolloutState,
    RuntimeState, User,
};
use crate::support::errors::OrNotFound;

/// Waiting requests listed one by one before the overview says "and N more".
const REQUESTS_LISTED: usize = 5;
const ROLLOUT_REPORTS_SEARCHED: u64 = 500;
const BUILDS_SEARCHED: u64 = 50;
const UNAPPROVED_LISTED: u64 = 5;

/// One thing that needs the provider, most urgent kinds first.
#[derive(Debug, Serialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum AttentionItem {
    #[serde(rename_all = "camelCase")]
    ReviewWaiting {
        id: Uuid,
        environment: String,
        tenant: TenantRef,
        feature: serde_json::Value,
        version: serde_json::Value,
        at: Timestamp,
    },
    #[serde(rename_all = "camelCase")]
    MoreReviews { count: usize },
    #[serde(rename_all = "camelCase")]
    RolloutBlocked {
        environment: String,
        tenant: TenantRef,
        hook: String,
        suspended: bool,
        message: Option<String>,
        at: Timestamp,
    },
    #[serde(rename_all = "camelCase")]
    RuntimeFailing {
        environment: String,
        instance_id: String,
        code: Option<String>,
        at: Timestamp,
    },
    #[serde(rename_all = "camelCase")]
    RuntimesBehind {
        environment: String,
        desired: i64,
        oldest: i64,
        behind: usize,
        total: usize,
    },
    #[serde(rename_all = "camelCase")]
    BuildFailed {
        id: Uuid,
        feature: String,
        environment: Option<String>,
        error: Option<String>,
        expired: bool,
        at: Timestamp,
    },
    #[serde(rename_all = "camelCase")]
    ArtifactUnapproved {
        build_id: Uuid,
        feature: String,
        version: String,
        at: Timestamp,
    },
}

/// What needs the provider in `application`, most urgent first.
pub async fn attention(member: &Member, application: &HostApplication) -> laravel::Result<Vec<AttentionItem>> {
    member.authorize(Ability::View)?;
    let environment_list = environments::list(application).await?;
    let mut items = waiting_reviews(&environment_list).await?;
    items.extend(blocked_rollouts(&environment_list).await?);
    for environment in &environment_list {
        items.extend(runtime_items(environment).await?);
    }
    items.extend(failed_builds(application, &environment_list).await?);
    items.extend(unapproved_artifacts(application).await?);
    Ok(items)
}

fn name_of(environments: &[Environment], id: Uuid) -> String {
    environments
        .iter()
        .find(|environment| environment.id == id)
        .map(|environment| environment.name.clone())
        .unwrap_or_default()
}

fn ids(environments: &[Environment]) -> Vec<Uuid> {
    environments.iter().map(|environment| environment.id).collect()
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

async fn waiting_reviews(environment_list: &[Environment]) -> laravel::Result<Vec<AttentionItem>> {
    if environment_list.is_empty() {
        return Ok(Vec::new());
    }
    let requests = PublicationRequest::query()
        .filter(
            PublicationRequest::environment_id.is_in(ids(environment_list))
                & PublicationRequest::state.eq(PublicationState::AwaitingApproval),
        )
        .order_by(PublicationRequest::created_at.asc())
        .get()
        .await?;
    let tenants = tenants(requests.iter().map(|request| request.tenant_id).collect()).await?;
    let mut items: Vec<AttentionItem> = requests
        .iter()
        .take(REQUESTS_LISTED)
        .filter_map(|request| {
            Some(AttentionItem::ReviewWaiting {
                id: request.id,
                environment: name_of(environment_list, request.environment_id),
                tenant: TenantRef::from(tenants.get(&request.tenant_id)?),
                feature: request.binding["feature"].clone(),
                version: request.binding["version"].clone(),
                at: request.created_at,
            })
        })
        .collect();
    if requests.len() > REQUESTS_LISTED {
        items.push(AttentionItem::MoreReviews {
            count: requests.len() - REQUESTS_LISTED,
        });
    }
    Ok(items)
}

/// Hooks whose latest rollout report (per tenant) is a refused activation or a suspension.
async fn blocked_rollouts(environment_list: &[Environment]) -> laravel::Result<Vec<AttentionItem>> {
    if environment_list.is_empty() {
        return Ok(Vec::new());
    }
    let reports = GuardRollout::query()
        .filter(GuardRollout::environment_id.is_in(ids(environment_list)))
        .order_by(GuardRollout::id.desc())
        .limit(ROLLOUT_REPORTS_SEARCHED)
        .get()
        .await?;
    let mut seen = BTreeSet::new();
    let latest: Vec<GuardRollout> = reports
        .into_iter()
        .filter(|report| seen.insert((report.environment_id, report.tenant_id, report.hook.clone())))
        .filter(|report| matches!(report.state, RolloutState::Blocked | RolloutState::Suspended))
        .collect();
    let tenants = tenants(latest.iter().map(|report| report.tenant_id).collect()).await?;
    Ok(latest
        .into_iter()
        .filter_map(|report| {
            Some(AttentionItem::RolloutBlocked {
                environment: name_of(environment_list, report.environment_id),
                tenant: TenantRef::from(tenants.get(&report.tenant_id)?),
                suspended: report.state == RolloutState::Suspended,
                hook: report.hook,
                message: report.message,
                at: report.created_at,
            })
        })
        .collect())
}

/// Runtimes reporting an error, and active runtimes still on an older generation than the one
/// published.
async fn runtime_items(environment: &Environment) -> laravel::Result<Vec<AttentionItem>> {
    let runtimes = environments::runtime_instances(environment).await?;
    let mut items: Vec<AttentionItem> = runtimes
        .iter()
        .filter(|runtime| runtime.state == RuntimeState::Error)
        .map(|runtime| AttentionItem::RuntimeFailing {
            environment: environment.name.clone(),
            instance_id: runtime.instance_id.clone(),
            code: runtime
                .last_error
                .as_ref()
                .and_then(|error| error["code"].as_str())
                .map(str::to_owned),
            at: runtime.last_seen_at,
        })
        .collect();
    let Some(desired) = snapshots::latest(environment).await? else {
        return Ok(items);
    };
    let active: Vec<i64> = runtimes
        .iter()
        .filter(|runtime| runtime.state == RuntimeState::Active)
        .map(|runtime| runtime.active_generation.unwrap_or(0))
        .collect();
    let behind: Vec<i64> = active
        .iter()
        .copied()
        .filter(|generation| *generation < desired.generation)
        .collect();
    if let Some(oldest) = behind.iter().min() {
        items.push(AttentionItem::RuntimesBehind {
            environment: environment.name.clone(),
            desired: desired.generation,
            oldest: *oldest,
            behind: behind.len(),
            total: active.len(),
        });
    }
    Ok(items)
}

/// Provider features whose latest build failed or expired.
async fn failed_builds(
    application: &HostApplication,
    environment_list: &[Environment],
) -> laravel::Result<Vec<AttentionItem>> {
    let features: BTreeMap<Uuid, String> = drafts::features(application)
        .await?
        .into_iter()
        .map(|feature| (feature.id, feature.slug))
        .collect();
    let runs = BuildRun::query()
        .filter(BuildRun::application_id.eq(application.id))
        .order_by(BuildRun::created_at.desc())
        .limit(BUILDS_SEARCHED)
        .get()
        .await?;
    let mut seen = BTreeSet::new();
    Ok(runs
        .into_iter()
        .filter(|run| run.feature_id.is_some_and(|id| features.contains_key(&id)))
        .filter(|run| seen.insert(run.feature_id))
        .filter(|run| matches!(run.status, BuildStatus::Failed | BuildStatus::Expired))
        .map(|run| AttentionItem::BuildFailed {
            id: run.id,
            feature: run
                .feature_id
                .and_then(|id| features.get(&id).cloned())
                .unwrap_or_default(),
            environment: run.environment_id.map(|id| name_of(environment_list, id)),
            error: run.error,
            expired: run.status == BuildStatus::Expired,
            at: run.finished_at.unwrap_or(run.created_at),
        })
        .collect())
}

/// Provider builds that succeeded and wait for a publisher's approval.
async fn unapproved_artifacts(application: &HostApplication) -> laravel::Result<Vec<AttentionItem>> {
    let artifacts = Artifact::query()
        .filter(
            Artifact::application_id.eq(application.id)
                & Artifact::approved_at.is_null()
                & Artifact::scope_tenant_id.is_null(),
        )
        .order_by(Artifact::created_at.desc())
        .limit(UNAPPROVED_LISTED)
        .get()
        .await?;
    let mut items = Vec::new();
    for artifact in artifacts {
        let feature = Feature::find(artifact.feature_id).await?.or_not_found()?;
        items.push(AttentionItem::ArtifactUnapproved {
            build_id: artifact.build_run_id,
            feature: feature.slug,
            version: artifact.version,
            at: artifact.created_at,
        });
    }
    Ok(items)
}

/// Something a tenant's installation went through, or a request a tenant made.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ActivityEntry {
    /// `published` (an approved request went out), `installed`, `updated`, `turned_off`,
    /// `rolled_back`, `restored` (by the tenant), `requested`, `refused`, `stale`.
    pub kind: &'static str,
    pub environment: String,
    pub tenant: TenantRef,
    pub feature: String,
    pub version: Option<String>,
    pub request: Option<Uuid>,
    /// Who decided (refusals), or the reason given.
    pub actor: Option<String>,
    pub reason: Option<String>,
    pub at: Timestamp,
}

/// What tenants' installations went through lately in `application`, newest first.
pub async fn activity(
    member: &Member,
    application: &HostApplication,
    limit: usize,
) -> laravel::Result<Vec<ActivityEntry>> {
    member.authorize(Ability::View)?;
    let environment_list = environments::list(application).await?;
    if environment_list.is_empty() {
        return Ok(Vec::new());
    }
    let installations: BTreeMap<Uuid, Installation> = Installation::query()
        .filter(Installation::environment_id.is_in(ids(&environment_list)))
        .get()
        .await?
        .into_iter()
        .map(|installation| (installation.id, installation))
        .collect();
    let revisions = if installations.is_empty() {
        Vec::new()
    } else {
        InstallationRevision::query()
            .filter(InstallationRevision::installation_id.is_in(installations.keys().copied().collect::<Vec<_>>()))
            .order_by(InstallationRevision::id.desc())
            .limit(u64::try_from(limit)?)
            .get()
            .await?
    };
    let requests = PublicationRequest::query()
        .filter(PublicationRequest::environment_id.is_in(ids(&environment_list)))
        .order_by(PublicationRequest::updated_at.desc())
        .limit(u64::try_from(limit)?)
        .get()
        .await?;

    let mut tenant_ids: BTreeSet<Uuid> = requests.iter().map(|request| request.tenant_id).collect();
    tenant_ids.extend(installations.values().map(|installation| installation.tenant_id));
    let tenants = tenants(tenant_ids).await?;
    let features: BTreeMap<Uuid, String> = Feature::query()
        .filter(Feature::application_id.eq(application.id))
        .get()
        .await?
        .into_iter()
        .map(|feature| (feature.id, feature.slug))
        .collect();
    let mut versions: BTreeMap<Uuid, String> = BTreeMap::new();
    for revision in &revisions {
        if !versions.contains_key(&revision.artifact_id) {
            let artifact = Artifact::find(revision.artifact_id).await?.or_not_found()?;
            versions.insert(artifact.id, artifact.version);
        }
    }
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
    for revision in &revisions {
        let Some(installation) = installations.get(&revision.installation_id) else {
            continue;
        };
        let Some(tenant) = tenants.get(&installation.tenant_id) else {
            continue;
        };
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
            environment: name_of(&environment_list, installation.environment_id),
            tenant: TenantRef::from(tenant),
            feature: features.get(&installation.feature_id).cloned().unwrap_or_default(),
            version: versions.get(&revision.artifact_id).cloned(),
            request: revision.publication_request_id,
            actor: None,
            reason: None,
            at: revision.created_at,
        });
    }
    for request in &requests {
        let Some(tenant) = tenants.get(&request.tenant_id) else {
            continue;
        };
        let mut entry = |kind: &'static str, at: Timestamp, actor: Option<String>, reason: Option<String>| {
            entries.push(ActivityEntry {
                kind,
                environment: name_of(&environment_list, request.environment_id),
                tenant: TenantRef::from(tenant),
                feature: request.binding["feature"].as_str().unwrap_or_default().to_owned(),
                version: request.binding["version"].as_str().map(str::to_owned),
                request: Some(request.id),
                actor,
                reason,
                at,
            });
        };
        if request.kind == PublicationKind::Publish {
            entry("requested", request.created_at, None, None);
        }
        let decided = request.decided_at.unwrap_or(request.updated_at);
        match request.state {
            PublicationState::Refused => entry(
                "refused",
                decided,
                request.decided_by.and_then(|id| deciders.get(&id).cloned()),
                request.decision_reason.clone(),
            ),
            PublicationState::Stale => entry("stale", decided, None, request.decision_reason.clone()),
            _ => {}
        }
    }
    entries.sort_by_key(|entry| std::cmp::Reverse(entry.at));
    entries.truncate(limit);
    Ok(entries)
}
