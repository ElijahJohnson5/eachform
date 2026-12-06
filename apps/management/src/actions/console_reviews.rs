//! The provider's review of tenant publication requests in the Console (ADR-0020): an inbox
//! across an application's environments and one request with everything a publisher decides on,
//! in facts the page phrases (the same `studio_review` facts Studio shows the tenant). Read-only:
//! deciding goes through `publication_requests::{approve, refuse}`, which re-check everything.

use std::collections::BTreeMap;

use laravel::str::Uuid;
use laravel::time::Timestamp;
use serde::Serialize;
use serde_json::{Value, json};

use crate::actions::access::Member;
use crate::actions::console_decisions::{self, DecisionRow, PolicyReading};
use crate::actions::console_freshness;
use crate::actions::console_vocabulary::{self, Vocabulary};
use crate::actions::publication_status::{self, PublicationView, StudioState};
use crate::actions::revision_contents::{self, RevisionContents};
use crate::actions::studio_review::{self, Change, Review};
use crate::actions::{contracts, environments, policy_decisions, publication_requests};
use crate::models::{
    Ability, Artifact, Environment, ExternalTenant, Feature, HostApplication, Installation, PublicationKind,
    PublicationRequest, PublicationState, StudioOffer, User,
};
use crate::support::blobs;
use crate::support::errors::OrNotFound;
use crate::support::names::{CollectionOperations, Names};

/// Waiting requests listed (the first ones get a change summary, which reads two revisions from
/// the blob store) and decided requests shown under them.
const WAITING: u64 = 100;
const SUMMARIZED: usize = 25;
const DECIDED: u64 = 30;

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TenantRef {
    pub external_id: String,
    pub name: Option<String>,
}

impl From<&ExternalTenant> for TenantRef {
    fn from(tenant: &ExternalTenant) -> Self {
        Self {
            external_id: tenant.external_id.clone(),
            name: tenant.name.clone(),
        }
    }
}

/// What a change is about, for phrasing: the facts and the page titles they refer to.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ChangeSummary {
    pub changes: Vec<Change>,
    pub page_titles: BTreeMap<String, String>,
    /// The host's description of each permission the changes name (from the active contract).
    pub permissions: BTreeMap<String, String>,
    /// The tenant had nothing installed: everything is new.
    pub first_publish: bool,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ReviewRow {
    pub id: Uuid,
    pub environment: String,
    pub tenant: TenantRef,
    pub feature: Value,
    /// The name a tenant gave its own feature in Studio (ADR-0033); `None` for the provider's.
    pub feature_name: Option<String>,
    pub version: Value,
    pub kind: crate::models::PublicationKind,
    pub state: PublicationState,
    /// What the request led to, in Studio's words (live, deploying, refused…).
    pub studio_state: Option<StudioState>,
    /// `offer` (a revision the provider offered), `studio_draft` (the tenant's own draft) or
    /// `restore` (an earlier revision the tenant ran).
    pub origin: &'static str,
    pub requested_at: Timestamp,
    pub decided_at: Option<Timestamp>,
    pub reason: Option<String>,
    /// For a waiting request: what it changes for the tenant.
    pub summary: Option<ChangeSummary>,
    /// Who decided a decided request: `policy` (automatically) or `provider`.
    pub decided_by: Option<&'static str>,
    /// Why the publish policy sent a waiting request to review.
    pub policy_reasons: Vec<crate::actions::console_reasons::ReasonLine>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Inbox {
    pub waiting: Vec<ReviewRow>,
    pub decided: Vec<ReviewRow>,
    /// Changes the policy refused outright (they never became requests), newest first.
    pub refused_by_policy: Vec<DecisionRow>,
}

/// The requests of every environment of `application`: those waiting for a decision, oldest
/// first (first come, first reviewed), then the latest decided ones.
pub async fn inbox(member: &Member, application: &HostApplication) -> laravel::Result<Inbox> {
    member.authorize(Ability::View)?;
    let environment_list = environments::list(application).await?;
    let ids: Vec<Uuid> = environment_list.iter().map(|environment| environment.id).collect();
    if ids.is_empty() {
        return Ok(Inbox {
            waiting: Vec::new(),
            decided: Vec::new(),
            refused_by_policy: Vec::new(),
        });
    }
    let waiting = PublicationRequest::query()
        .filter(
            PublicationRequest::environment_id.is_in(ids.clone())
                & PublicationRequest::state.eq(PublicationState::AwaitingApproval),
        )
        .order_by(PublicationRequest::created_at.asc())
        .limit(WAITING)
        .get()
        .await?;
    let decided = PublicationRequest::query()
        .filter(
            PublicationRequest::environment_id.is_in(ids)
                & PublicationRequest::state.ne(PublicationState::AwaitingApproval),
        )
        .order_by(PublicationRequest::updated_at.desc())
        .limit(DECIDED)
        .get()
        .await?;
    let tenants = tenants_of(waiting.iter().chain(&decided)).await?;
    let waiting_ids: Vec<Uuid> = waiting.iter().map(|request| request.id).collect();
    let mut reasons = console_decisions::review_reasons(&waiting_ids).await?;
    let decided_ids: Vec<Uuid> = decided.iter().map(|request| request.id).collect();
    let deciders = console_decisions::deciders(&decided_ids).await?;
    let environment_of = |id: Uuid| environment_list.iter().find(|environment| environment.id == id);

    let mut waiting_rows = Vec::new();
    for (index, request) in waiting.iter().enumerate() {
        let (Some(tenant), Some(environment)) =
            (tenants.get(&request.tenant_id), environment_of(request.environment_id))
        else {
            continue;
        };
        let summary = if index < SUMMARIZED {
            Some(summary(environment, request).await?.0)
        } else {
            None
        };
        let mut waiting_row = row(
            request,
            environment,
            tenant,
            summary,
            Some(StudioState::AwaitingApproval),
        );
        waiting_row.policy_reasons = reasons.remove(&request.id).unwrap_or_default();
        waiting_row.feature_name = feature_name(request).await?;
        waiting_rows.push(waiting_row);
    }
    let mut decided_rows = Vec::new();
    for request in &decided {
        let (Some(tenant), Some(environment)) =
            (tenants.get(&request.tenant_id), environment_of(request.environment_id))
        else {
            continue;
        };
        let state = publication_status::view(request).await?.state;
        let mut decided_row = row(request, environment, tenant, None, Some(state));
        decided_row.decided_by = deciders.get(&request.id).copied();
        decided_row.feature_name = feature_name(request).await?;
        decided_rows.push(decided_row);
    }
    Ok(Inbox {
        waiting: waiting_rows,
        decided: decided_rows,
        refused_by_policy: console_decisions::denials(&environment_list, DECIDED).await?,
    })
}

async fn tenants_of<'a>(
    requests: impl Iterator<Item = &'a PublicationRequest>,
) -> laravel::Result<BTreeMap<Uuid, ExternalTenant>> {
    let ids: Vec<Uuid> = requests.map(|request| request.tenant_id).collect();
    if ids.is_empty() {
        return Ok(BTreeMap::new());
    }
    Ok(ExternalTenant::query()
        .filter(ExternalTenant::id.is_in(ids))
        .get()
        .await?
        .into_iter()
        .map(|tenant| (tenant.id, tenant))
        .collect())
}

async fn feature_name(request: &PublicationRequest) -> laravel::Result<Option<String>> {
    Ok(Feature::find(request.feature_id)
        .await?
        .and_then(|feature| feature.display_name))
}

fn row(
    request: &PublicationRequest,
    environment: &Environment,
    tenant: &ExternalTenant,
    summary: Option<ChangeSummary>,
    studio_state: Option<StudioState>,
) -> ReviewRow {
    ReviewRow {
        id: request.id,
        environment: environment.name.clone(),
        studio_state,
        tenant: TenantRef::from(tenant),
        feature: request.binding["feature"].clone(),
        feature_name: None,
        version: request.binding["version"].clone(),
        kind: request.kind,
        state: request.state,
        origin: if request.kind == PublicationKind::Rollback {
            "restore"
        } else if request.binding["origin"].is_object() {
            "studio_draft"
        } else {
            "offer"
        },
        requested_at: request.created_at,
        decided_at: request.decided_at,
        reason: request.decision_reason.clone(),
        summary,
        decided_by: None,
        policy_reasons: Vec::new(),
    }
}

/// The request's revision against the one the tenant had when asking, as review facts.
async fn summary(
    environment: &Environment,
    request: &PublicationRequest,
) -> laravel::Result<(ChangeSummary, Review, RevisionContents)> {
    let contract = contracts::active(environment).await?.map(|contract| contract.bundle);
    let artifact = Artifact::find(request.artifact_id).await?.or_not_found()?;
    let contents = revision_contents::load(&artifact).await?;
    let operations: CollectionOperations =
        serde_json::from_value(request.binding["grants"]["collectionOperations"].clone()).unwrap_or_default();
    let review = studio_review::review(&contents, &operations, contract.as_ref());
    let base = match request.base_artifact_id {
        Some(id) => Some(base_review(request, id, contract.as_ref()).await?),
        None => None,
    };
    let mut page_titles: BTreeMap<String, String> = BTreeMap::new();
    for page in base.iter().flat_map(|base| &base.pages).chain(&review.pages) {
        page_titles.insert(page.id.clone(), page.title.clone());
    }
    let permissions = base
        .iter()
        .flat_map(|base| &base.permissions)
        .chain(&review.permissions)
        .filter_map(|permission| Some((permission.name.clone(), permission.description.clone()?)))
        .collect();
    let changes = studio_review::changes(base.as_ref(), &review);
    Ok((
        ChangeSummary {
            changes,
            page_titles,
            permissions,
            first_publish: base.is_none(),
        },
        review,
        contents,
    ))
}

async fn base_review(request: &PublicationRequest, base_id: Uuid, contract: Option<&Value>) -> laravel::Result<Review> {
    let artifact = Artifact::find(base_id).await?.or_not_found()?;
    let contents = revision_contents::load(&artifact).await?;
    let installation = installation_of(request).await?;
    let operations = match installation {
        Some(installation) if installation.artifact_id == base_id => installation.collection_operations,
        _ => contents.required_operations()?,
    };
    Ok(studio_review::review(&contents, &operations, contract))
}

async fn installation_of(request: &PublicationRequest) -> laravel::Result<Option<Installation>> {
    Installation::query()
        .filter(
            Installation::environment_id.eq(request.environment_id)
                & Installation::tenant_id.eq(request.tenant_id)
                & Installation::feature_id.eq(request.feature_id),
        )
        .first()
        .await
}

/// The digests the page shows and its approval quotes.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Decision {
    pub artifact_digest: Value,
    pub binding_digest: String,
    pub evidence: Vec<String>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RevisionRef {
    pub version: String,
    pub artifact_digest: String,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CurrentInstallation {
    pub version: String,
    pub artifact_digest: String,
    pub enabled: bool,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ReviewDetail {
    pub request: ReviewRow,
    pub status: PublicationView,
    pub review: Review,
    pub base: Option<RevisionRef>,
    pub current: Option<CurrentInstallation>,
    pub pages: Vec<Value>,
    /// Host slots the revision fills (previewed on the artifact preview page).
    pub slots: Vec<String>,
    pub fixtures: Value,
    /// Host hooks the revision guards: after approval, the app's guard rollout must switch them on.
    pub hooks: Names,
    pub freshness: Option<console_freshness::Freshness>,
    pub decision: Decision,
    pub decided_by: Option<String>,
    pub binding: Value,
    /// The publish policy's decision when the tenant asked: why it waits (or went live).
    pub policy: Option<PolicyReading>,
    /// The region layouts it adds, changes or removes (`region.replace` facts, ADR-0031).
    pub regions: Vec<Value>,
    /// The menus it arranges (`navigation.arrange` and `navigation.hide` facts, ADR-0041).
    pub menus: Vec<Value>,
    /// For a restore: the earlier revision's own history with this tenant.
    pub restore: Option<RestoreView>,
    /// The host's descriptions of the permissions and capabilities the revision uses.
    pub vocabulary: Vocabulary,
}

/// What a restore brings back: an earlier revision the tenant ran, and when it was approved.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RestoreView {
    pub version: String,
    pub approved_at: Option<Timestamp>,
    pub installed_at: Option<Timestamp>,
}

/// One request of the member's application in `environment` (another organization's,
/// application's or environment's id is not found).
pub async fn detail(member: &Member, app: &str, environment_name: &str, id: Uuid) -> laravel::Result<ReviewDetail> {
    let (_, environment, request) = publication_requests::find(member, app, environment_name, id).await?;
    let tenant = ExternalTenant::find(request.tenant_id).await?.or_not_found()?;
    let artifact = Artifact::find(request.artifact_id).await?.or_not_found()?;
    let status = publication_status::view(&request).await?;
    let (summary, review, contents) = summary(&environment, &request).await?;
    let base = match request.base_artifact_id {
        Some(id) => Artifact::find(id).await?.map(|artifact| RevisionRef {
            version: artifact.version,
            artifact_digest: artifact.digest,
        }),
        None => None,
    };
    let current = match installation_of(&request).await? {
        Some(installation) => Artifact::find(installation.artifact_id)
            .await?
            .map(|artifact| CurrentInstallation {
                version: artifact.version,
                artifact_digest: artifact.digest,
                enabled: installation.desired_state == crate::models::DesiredState::Enabled,
            }),
        None => None,
    };
    let fixtures = match request.offer_id {
        Some(offer_id) => match StudioOffer::find(offer_id).await? {
            Some(offer) => blobs::get_json(&offer.fixtures_digest).await?,
            None => Value::Null,
        },
        None => Value::Null,
    };
    let freshness = if request.state == PublicationState::AwaitingApproval {
        Some(console_freshness::of(&environment, &tenant, &request).await?)
    } else {
        None
    };
    let evidence = status
        .evidence
        .as_ref()
        .and_then(|evidence| evidence["evidence"].as_array())
        .map(|rows| {
            rows.iter()
                .filter_map(|row| row["digest"].as_str().map(str::to_owned))
                .collect()
        })
        .unwrap_or_default();
    let decided_by = match request.decided_by {
        Some(user) => User::find(user).await?.map(|user| user.name),
        None => None,
    };
    let policy = console_decisions::policy_reading(&request, &environment.name).await?;
    let regions = console_decisions::region_facts(&request).await?;
    let menus = console_decisions::menu_facts(&request).await?;
    let restore = if request.kind == PublicationKind::Rollback {
        Some(RestoreView {
            version: artifact.version.clone(),
            approved_at: artifact.approved_at,
            installed_at: prior_installed_at(&request).await?,
        })
    } else {
        None
    };
    let pages = contents
        .pages
        .iter()
        .map(|page| {
            json!({
                "id": page.id,
                "slug": page.page.slug,
                "title": page.page.title,
                "navigation": page.page.navigation.as_ref().map(|entry| &entry.label),
                "audience": page.page.audience.as_ref().map(|audience| &audience.roles),
                "parent": page.page.parent,
                "tree": page.tree,
            })
        })
        .collect();
    let mut request_row = row(&request, &environment, &tenant, Some(summary), Some(status.state));
    request_row.decided_by = console_decisions::deciders(&[request.id]).await?.remove(&request.id);
    request_row.feature_name = feature_name(&request).await?;
    Ok(ReviewDetail {
        request: request_row,
        decision: Decision {
            artifact_digest: request.binding["artifact"].clone(),
            binding_digest: request.binding_digest.clone(),
            evidence,
        },
        binding: request.binding.clone(),
        slots: artifact.manifest["ui"]
            .as_object()
            .map(|slots| slots.keys().cloned().collect())
            .unwrap_or_default(),
        hooks: artifact.hooks(),
        status,
        review,
        base,
        current,
        pages,
        fixtures,
        freshness,
        decided_by,
        policy,
        regions,
        menus,
        restore,
        vocabulary: console_vocabulary::of(&environment).await?,
    })
}

/// When the restored revision was installed for the tenant before, from the restore's recorded
/// evidence (`priorApproval.installedAt`).
async fn prior_installed_at(request: &PublicationRequest) -> laravel::Result<Option<Timestamp>> {
    let decision = policy_decisions::policy_decision_for_request(request.id).await?;
    Ok(decision
        .and_then(|decision| decision.evidence)
        .and_then(|evidence| serde_json::from_value(evidence["priorApproval"]["installedAt"].clone()).ok()))
}
