use std::collections::BTreeMap;

use laravel::auth::Authenticated;
use laravel::inertia::{self, Page};
use laravel::str::Uuid;
use laravel::time::Timestamp;
use serde::Serialize;
use serde_json::Value;

use crate::actions::access::Member;
use crate::actions::{console_nav, contracts, environments, snapshots};
use crate::models::{
    Ability, Artifact, AuditEvent, BuildRun, BuildStatus, DesiredState, Environment, ExternalTenant, Feature,
    FeatureDraft, HostApplication, Installation, Membership, Organization, Role, RuntimeInstance, RuntimeState, User,
};

/// What each list on the overview holds at most, per organization.
const RECENT_BUILDS: u64 = 8;
const AWAITING_APPROVAL: u64 = 10;
const ACTIVITY: u64 = 12;
const RUNTIMES_PER_ENVIRONMENT: usize = 20;

/// Props of `resources/js/pages/Dashboard.tsx`; keep its `Props` type in step.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ShowProps {
    pub name: String,
    pub overview: Vec<OrganizationOverview>,
}

/// One organization the user belongs to, as the overview shows it.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OrganizationOverview {
    pub slug: String,
    pub name: String,
    pub role: Role,
    pub can_approve: bool,
    pub applications: Vec<ApplicationOverview>,
    pub awaiting_approval: Vec<AwaitingApproval>,
    pub recent_builds: Vec<RecentBuild>,
    pub activity: Vec<Activity>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ApplicationOverview {
    pub slug: String,
    pub name: String,
    pub feature_count: u64,
    /// Tenant requests waiting for a provider decision, in every environment.
    pub pending_reviews: u64,
    pub environments: Vec<EnvironmentOverview>,
}

/// An environment's desired state against what its runtimes last acknowledged.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct EnvironmentOverview {
    pub name: String,
    pub is_test: bool,
    pub lease_seconds: i64,
    pub active_contract: Option<String>,
    pub desired: Option<DesiredGeneration>,
    pub pending_publications: u64,
    pub tenant_count: u64,
    pub enabled_installations: u64,
    pub runtimes: Vec<RuntimeSummary>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DesiredGeneration {
    pub generation: i64,
    pub issued_at: Timestamp,
    pub not_after: Timestamp,
}

/// A runtime's last acknowledgement, without its snapshot or error payloads.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RuntimeSummary {
    pub instance_id: String,
    pub state: RuntimeState,
    pub active_generation: Option<i64>,
    pub last_seen_at: Timestamp,
    /// Kill-switch entries while the runtime reports a kill switch; `None` when it is off.
    pub kill_switch_entries: Option<i64>,
    pub error_code: Option<String>,
}

/// An artifact no publisher has approved yet.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AwaitingApproval {
    pub app: String,
    pub feature: Option<String>,
    pub version: String,
    pub digest: String,
    pub build_run_id: Uuid,
    pub created_at: Timestamp,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RecentBuild {
    pub id: Uuid,
    pub app: String,
    pub feature: Option<String>,
    pub revision: Option<i64>,
    pub environment: Option<String>,
    pub state: BuildStatus,
    pub created_at: Timestamp,
    pub finished_at: Option<Timestamp>,
}

/// An audit event as a line of activity: who did what where, never its before/after payloads.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Activity {
    pub id: Uuid,
    pub action: String,
    pub actor: String,
    pub app: Option<String>,
    pub environment: Option<String>,
    pub subject_type: String,
    pub reason: Option<String>,
    pub created_at: Timestamp,
}

/// `GET /dashboard`: every organization of the signed-in user, its environments' runtime state,
/// artifacts awaiting approval, recent builds and activity. Each organization is read through
/// the user's own membership, so nothing of another organization can appear.
#[laravel::auth::page(home)]
pub async fn show(user: Authenticated<User>) -> laravel::Result<Page> {
    let mut overview = Vec::new();
    for (member, organization) in memberships(&user).await? {
        overview.push(organization_overview(&member, organization).await?);
    }

    Ok(inertia::render(
        "Dashboard",
        ShowProps {
            name: user.name.clone(),
            overview,
        },
    ))
}

async fn memberships(user: &User) -> laravel::Result<Vec<(Member, Organization)>> {
    let organization_ids: Vec<Uuid> = Membership::query()
        .filter(Membership::user_id.eq(user.id))
        .get()
        .await?
        .into_iter()
        .map(|membership| membership.organization_id)
        .collect();
    if organization_ids.is_empty() {
        return Ok(Vec::new());
    }
    let organizations = Organization::query()
        .filter(Organization::id.is_in(organization_ids))
        .order_by(Organization::name.asc())
        .get()
        .await?;

    let mut members = Vec::new();
    for organization in organizations {
        members.push((Member::of(user, organization.id).await?, organization));
    }
    Ok(members)
}

async fn organization_overview(member: &Member, organization: Organization) -> laravel::Result<OrganizationOverview> {
    let applications = environments::applications(member).await?;
    let mut environment_names = BTreeMap::new();
    let mut application_rows = Vec::new();
    for application in &applications {
        let environment_list = environments::list(application).await?;
        let mut environment_rows = Vec::new();
        for environment in &environment_list {
            environment_names.insert(environment.id, environment.name.clone());
            environment_rows.push(environment_overview(environment).await?);
        }
        application_rows.push(ApplicationOverview {
            slug: application.slug.clone(),
            name: application.name.clone(),
            feature_count: Feature::query()
                .filter(Feature::application_id.eq(application.id) & Feature::owner_tenant_id.is_null())
                .count()
                .await?,
            pending_reviews: console_nav::pending_reviews(&environment_list).await?,
            environments: environment_rows,
        });
    }

    let application_slugs: BTreeMap<Uuid, String> = applications
        .iter()
        .map(|application| (application.id, application.slug.clone()))
        .collect();
    let (recent_builds, awaiting_approval) = if applications.is_empty() {
        (Vec::new(), Vec::new())
    } else {
        releases_in_flight(&applications, &application_slugs, &environment_names).await?
    };

    Ok(OrganizationOverview {
        slug: organization.slug,
        name: organization.name,
        role: member.role,
        can_approve: member.can(Ability::Approve),
        applications: application_rows,
        awaiting_approval,
        recent_builds,
        activity: activity(member, &application_slugs, &environment_names).await?,
    })
}

pub async fn environment_overview(environment: &Environment) -> laravel::Result<EnvironmentOverview> {
    let runtimes = environments::runtime_instances(environment).await?;
    Ok(EnvironmentOverview {
        name: environment.name.clone(),
        is_test: environment.is_test,
        lease_seconds: environment.lease_seconds,
        active_contract: contracts::active(environment).await?.map(|contract| contract.digest),
        desired: snapshots::latest(environment).await?.map(|snapshot| DesiredGeneration {
            generation: snapshot.generation,
            issued_at: snapshot.issued_at,
            not_after: snapshot.not_after,
        }),
        pending_publications: snapshots::pending(environment).await?,
        tenant_count: ExternalTenant::query()
            .filter(ExternalTenant::environment_id.eq(environment.id))
            .count()
            .await?,
        enabled_installations: Installation::query()
            .filter(
                Installation::environment_id.eq(environment.id) & Installation::desired_state.eq(DesiredState::Enabled),
            )
            .count()
            .await?,
        runtimes: runtimes
            .into_iter()
            .take(RUNTIMES_PER_ENVIRONMENT)
            .map(runtime_summary)
            .collect(),
    })
}

fn runtime_summary(instance: RuntimeInstance) -> RuntimeSummary {
    RuntimeSummary {
        kill_switch_entries: instance
            .kill_switch
            .as_ref()
            .filter(|kill_switch| !kill_switch.is_null())
            .map(|kill_switch| kill_switch.get("entries").and_then(Value::as_i64).unwrap_or(0)),
        error_code: instance
            .last_error
            .as_ref()
            .and_then(|error| error.get("code"))
            .and_then(Value::as_str)
            .map(str::to_owned),
        instance_id: instance.instance_id,
        state: instance.state,
        active_generation: instance.active_generation,
        last_seen_at: instance.last_seen_at,
    }
}

/// The organization's newest builds and its artifacts still awaiting approval.
async fn releases_in_flight(
    applications: &[HostApplication],
    application_slugs: &BTreeMap<Uuid, String>,
    environment_names: &BTreeMap<Uuid, String>,
) -> laravel::Result<(Vec<RecentBuild>, Vec<AwaitingApproval>)> {
    let application_ids: Vec<Uuid> = applications.iter().map(|application| application.id).collect();
    let runs = BuildRun::query()
        .filter(BuildRun::application_id.is_in(application_ids.clone()))
        .order_by(BuildRun::created_at.desc())
        .limit(RECENT_BUILDS)
        .get()
        .await?;
    let unapproved = Artifact::query()
        .filter(Artifact::application_id.is_in(application_ids) & Artifact::approved_at.is_null())
        .order_by(Artifact::created_at.desc())
        .limit(AWAITING_APPROVAL)
        .get()
        .await?;

    let feature_ids: Vec<Uuid> = runs
        .iter()
        .filter_map(|run| run.feature_id)
        .chain(unapproved.iter().map(|artifact| artifact.feature_id))
        .collect();
    let features: BTreeMap<Uuid, String> = if feature_ids.is_empty() {
        BTreeMap::new()
    } else {
        Feature::query()
            .filter(Feature::id.is_in(feature_ids))
            .get()
            .await?
            .into_iter()
            .map(|feature| (feature.id, feature.slug))
            .collect()
    };
    let draft_ids: Vec<Uuid> = runs.iter().filter_map(|run| run.draft_id).collect();
    let revisions: BTreeMap<Uuid, i64> = if draft_ids.is_empty() {
        BTreeMap::new()
    } else {
        FeatureDraft::query()
            .filter(FeatureDraft::id.is_in(draft_ids))
            .get()
            .await?
            .into_iter()
            .map(|draft| (draft.id, draft.revision))
            .collect()
    };
    let slug_of = |id: Uuid| application_slugs.get(&id).cloned().unwrap_or_default();

    let builds = runs
        .into_iter()
        .map(|run| RecentBuild {
            id: run.id,
            app: slug_of(run.application_id),
            feature: run.feature_id.and_then(|id| features.get(&id).cloned()),
            revision: run.draft_id.and_then(|id| revisions.get(&id).copied()),
            environment: run.environment_id.and_then(|id| environment_names.get(&id).cloned()),
            state: run.status,
            created_at: run.created_at,
            finished_at: run.finished_at,
        })
        .collect();
    let awaiting = unapproved
        .into_iter()
        .map(|artifact| AwaitingApproval {
            app: slug_of(artifact.application_id),
            feature: features.get(&artifact.feature_id).cloned(),
            version: artifact.version,
            digest: artifact.digest,
            build_run_id: artifact.build_run_id,
            created_at: artifact.created_at,
        })
        .collect();
    Ok((builds, awaiting))
}

/// The organization's newest audit events, named for display.
async fn activity(
    member: &Member,
    application_slugs: &BTreeMap<Uuid, String>,
    environment_names: &BTreeMap<Uuid, String>,
) -> laravel::Result<Vec<Activity>> {
    if !member.can(Ability::View) {
        return Ok(Vec::new());
    }
    let events = AuditEvent::query()
        .filter(AuditEvent::organization_id.eq(member.organization_id))
        .order_by(AuditEvent::created_at.desc())
        .order_by(AuditEvent::id.desc())
        .limit(ACTIVITY)
        .get()
        .await?;

    let user_ids: Vec<i64> = events
        .iter()
        .filter(|event| event.actor_type == "user" || event.actor_type == "user_token")
        .filter_map(|event| event.actor_id.split(':').next()?.parse().ok())
        .collect();
    let names: BTreeMap<i64, String> = if user_ids.is_empty() {
        BTreeMap::new()
    } else {
        User::query()
            .filter(User::id.is_in(user_ids))
            .get()
            .await?
            .into_iter()
            .map(|user| (user.id, user.name))
            .collect()
    };

    Ok(events
        .into_iter()
        .map(|event| Activity {
            actor: actor_name(&event, &names),
            app: event.application_id.and_then(|id| application_slugs.get(&id).cloned()),
            environment: event.environment_id.and_then(|id| environment_names.get(&id).cloned()),
            id: event.id,
            action: event.action,
            subject_type: event.subject_type,
            reason: event.reason,
            created_at: event.created_at,
        })
        .collect())
}

fn actor_name(event: &AuditEvent, names: &BTreeMap<i64, String>) -> String {
    let user = || {
        event
            .actor_id
            .split(':')
            .next()
            .and_then(|id| id.parse::<i64>().ok())
            .and_then(|id| names.get(&id).cloned())
            .unwrap_or_else(|| event.actor_id.clone())
    };
    match event.actor_type.as_str() {
        "system" => "control plane".to_owned(),
        "user" => user(),
        "user_token" => format!("{} (CLI token)", user()),
        "operator" => format!("operator {}", event.actor_id),
        other => other.replace('_', " "),
    }
}
