//! Where a feature stands for each tenant in each environment, in the words Studio uses (live,
//! deploying, blocked, waiting for review), for the Console's feature pages. Live means a runtime
//! acknowledged the generation that carried the installation's current desired state, and, for a
//! revision with guards, the app's guard rollout enforces it (ADR-0021, ADR-0026), as Studio's
//! `publication_status` decides for a request. Read-only.

use std::collections::BTreeMap;

use laravel::str::Uuid;
use laravel::time::Timestamp;
use serde::Serialize;

use crate::actions::console_reviews::TenantRef;
use crate::actions::guard_rollouts::{self, Rollout};
use crate::actions::unreachable_ui::{Context, UnreachableUi};
use crate::actions::{environments, installation_checks, installation_history, snapshots};
use crate::models::{
    Artifact, DeploymentSnapshot, DesiredState, Environment, ExternalTenant, Feature, HostApplication, Installation,
    PublicationRequest, PublicationState, TurnedOffBy,
};
use crate::support::errors::OrNotFound;

/// Generations searched for the one that carried an installation's change.
const GENERATIONS_SEARCHED: u64 = 200;
const HISTORY_SHOWN: usize = 6;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum InstallState {
    Live,
    Deploying,
    Blocked,
    TurnedOff,
    NotInstalled,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Revision {
    pub version: String,
    pub artifact_digest: String,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WaitingRequest {
    pub id: Uuid,
    pub version: serde_json::Value,
    pub at: Timestamp,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HistoryEntry {
    pub version: String,
    pub artifact_digest: String,
    pub cause: String,
    pub enabled: bool,
    pub request: Option<Uuid>,
    pub at: Timestamp,
}

/// One tenant's state of the feature in one environment.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TenantStatus {
    pub environment: String,
    pub tenant: TenantRef,
    pub state: InstallState,
    /// Who turned it off (ADR-0043): the tenant in Studio, or the provider.
    pub turned_off_by: Option<TurnedOffBy>,
    /// The revision the tenant should run (installed and enabled, or turned off).
    pub revision: Option<Revision>,
    /// Why it is still deploying or blocked, when the guard rollout says.
    pub reason: Option<String>,
    pub waiting: Option<WaitingRequest>,
    pub carried_by: Option<i64>,
    pub observed_generation: Option<i64>,
    pub observed_artifact: Option<String>,
    pub changed_at: Option<Timestamp>,
    pub history: Vec<HistoryEntry>,
    /// UI of the installed revision the runtime always withholds for a permission (`unreachable_ui`).
    pub unreachable: Vec<UnreachableUi>,
}

/// Every tenant with an installation of `feature` or a request for it, per environment.
pub async fn of_feature(application: &HostApplication, feature: &Feature) -> laravel::Result<Vec<TenantStatus>> {
    let mut out = Vec::new();
    for environment in environments::list(application).await? {
        out.extend(in_environment(&environment, feature).await?);
    }
    Ok(out)
}

async fn in_environment(environment: &Environment, feature: &Feature) -> laravel::Result<Vec<TenantStatus>> {
    let installations = Installation::query()
        .filter(Installation::environment_id.eq(environment.id) & Installation::feature_id.eq(feature.id))
        .get()
        .await?;
    let waiting = PublicationRequest::query()
        .filter(
            PublicationRequest::environment_id.eq(environment.id)
                & PublicationRequest::feature_id.eq(feature.id)
                & PublicationRequest::state.eq(PublicationState::AwaitingApproval),
        )
        .get()
        .await?;
    if installations.is_empty() && waiting.is_empty() {
        return Ok(Vec::new());
    }
    let generations = snapshots::recent(environment, GENERATIONS_SEARCHED).await?;
    let context = Context::of(environment).await?;
    let mut tenant_ids: Vec<Uuid> = installations
        .iter()
        .map(|installation| installation.tenant_id)
        .collect();
    tenant_ids.extend(waiting.iter().map(|request| request.tenant_id));
    let tenants: BTreeMap<Uuid, ExternalTenant> = ExternalTenant::query()
        .filter(ExternalTenant::id.is_in(tenant_ids.clone()))
        .order_by(ExternalTenant::external_id.asc())
        .get()
        .await?
        .into_iter()
        .map(|tenant| (tenant.id, tenant))
        .collect();

    let mut out = Vec::new();
    for tenant in tenants.values() {
        let installation = installations
            .iter()
            .find(|installation| installation.tenant_id == tenant.id);
        let request = waiting.iter().find(|request| request.tenant_id == tenant.id);
        let mut status = match installation {
            Some(installation) => {
                installed(
                    environment,
                    feature,
                    tenant,
                    installation,
                    &generations,
                    context.as_ref(),
                )
                .await?
            }
            None => TenantStatus {
                environment: environment.name.clone(),
                tenant: TenantRef::from(tenant),
                state: InstallState::NotInstalled,
                turned_off_by: None,
                revision: None,
                reason: None,
                waiting: None,
                carried_by: None,
                observed_generation: None,
                observed_artifact: None,
                changed_at: None,
                history: Vec::new(),
                unreachable: Vec::new(),
            },
        };
        status.waiting = request.map(|request| WaitingRequest {
            id: request.id,
            version: request.binding["version"].clone(),
            at: request.created_at,
        });
        out.push(status);
    }
    Ok(out)
}

async fn installed(
    environment: &Environment,
    feature: &Feature,
    tenant: &ExternalTenant,
    installation: &Installation,
    generations: &[DeploymentSnapshot],
    context: Option<&Context>,
) -> laravel::Result<TenantStatus> {
    let artifact = Artifact::find(installation.artifact_id).await?.or_not_found()?;
    let unreachable = match context {
        Some(context) => installation_checks::of_installation(context, installation).await?,
        None => Vec::new(),
    };
    let carried_by = snapshots::carried_by(generations, installation.updated_at);
    let observed = installation.observed_artifact_digest.as_deref() == Some(artifact.digest.as_str())
        && matches!((carried_by, installation.observed_generation), (Some(carried), Some(seen)) if seen >= carried);
    let (state, reason) = match (installation.desired_state, observed, carried_by) {
        (DesiredState::Disabled, _, _) => (InstallState::TurnedOff, None),
        (DesiredState::Enabled, true, Some(carried)) if !artifact.hooks().as_slice().is_empty() => {
            match guard_rollouts::rollout_of(&artifact, &feature.slug, environment.id, tenant.id, carried)
                .await?
                .0
            {
                Rollout::Complete => (InstallState::Live, None),
                Rollout::Pending(reason) => (InstallState::Deploying, Some(reason)),
                Rollout::Blocked(reason) => (InstallState::Blocked, Some(reason)),
            }
        }
        (DesiredState::Enabled, true, _) => (InstallState::Live, None),
        (DesiredState::Enabled, false, _) => (InstallState::Deploying, None),
    };
    Ok(TenantStatus {
        environment: environment.name.clone(),
        tenant: TenantRef::from(tenant),
        state,
        turned_off_by: installation.turned_off_by,
        revision: Some(Revision {
            version: artifact.version.clone(),
            artifact_digest: artifact.digest.clone(),
        }),
        reason,
        waiting: None,
        carried_by,
        observed_generation: installation.observed_generation,
        observed_artifact: installation.observed_artifact_digest.clone(),
        changed_at: Some(installation.updated_at),
        history: history(installation).await?,
        unreachable,
    })
}

/// The installation's latest revisions, newest first.
async fn history(installation: &Installation) -> laravel::Result<Vec<HistoryEntry>> {
    let revisions = installation_history::revisions(installation.id).await?;
    let mut out = Vec::new();
    for revision in revisions.iter().rev().take(HISTORY_SHOWN) {
        let artifact = Artifact::find(revision.artifact_id).await?.or_not_found()?;
        out.push(HistoryEntry {
            version: artifact.version,
            artifact_digest: artifact.digest,
            cause: revision.cause.clone(),
            enabled: revision.desired_state == DesiredState::Enabled,
            request: revision.publication_request_id,
            at: revision.created_at,
        });
    }
    Ok(out)
}

/// The tenant that made `feature` in Studio (ADR-0033), or `None` for a provider feature.
pub async fn made_by(feature: &Feature) -> laravel::Result<Option<TenantRef>> {
    if !feature.is_tenant_made() {
        return Ok(None);
    }
    let Some(owner) = feature.owner_tenant_id else {
        return Ok(None);
    };
    Ok(ExternalTenant::find(owner).await?.as_ref().map(TenantRef::from))
}

/// A feature as the features list shows it: its newest version and its tenants by state.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FeatureSummary {
    pub slug: String,
    /// A tenant's own feature's display name (ADR-0033); `None` for the provider's.
    pub name: Option<String>,
    /// The tenant that made the feature in Studio; `None` for the provider's.
    pub made_by: Option<TenantRef>,
    pub latest_version: Option<String>,
    pub live: usize,
    pub deploying: usize,
    pub blocked: usize,
    pub turned_off: usize,
    pub waiting: usize,
    pub environments: Vec<String>,
    pub created_at: Timestamp,
}

pub async fn summary(application: &HostApplication, feature: &Feature) -> laravel::Result<FeatureSummary> {
    let statuses = of_feature(application, feature).await?;
    let count = |state: InstallState| statuses.iter().filter(|status| status.state == state).count();
    let mut environment_names: Vec<String> = statuses.iter().map(|status| status.environment.clone()).collect();
    environment_names.dedup();
    // A tenant's own feature has only its tenant's draft builds; a provider feature's newest
    // version is the provider's.
    let scope = if feature.is_tenant_made() {
        Artifact::feature_id.eq(feature.id)
    } else {
        Artifact::feature_id.eq(feature.id) & Artifact::scope_tenant_id.is_null()
    };
    let latest = Artifact::query()
        .filter(scope)
        .order_by(Artifact::created_at.desc())
        .first()
        .await?;
    Ok(FeatureSummary {
        slug: feature.slug.clone(),
        name: feature.display_name.clone(),
        made_by: made_by(feature).await?,
        latest_version: latest.map(|artifact| artifact.version),
        live: count(InstallState::Live),
        deploying: count(InstallState::Deploying),
        blocked: count(InstallState::Blocked),
        turned_off: count(InstallState::TurnedOff),
        waiting: statuses.iter().filter(|status| status.waiting.is_some()).count(),
        environments: environment_names,
        created_at: feature.created_at,
    })
}
