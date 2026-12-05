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
use crate::actions::publication_status::{self, PublicationView, StudioState};
use crate::actions::revision_contents::{self, RevisionContents};
use crate::actions::studio_review::{self, Change, Review};
use crate::actions::{contracts, environments, publication_binding, publication_requests};
use crate::models::{
    Ability, Artifact, Environment, ExternalTenant, HostApplication, Installation, PublicationRequest,
    PublicationState, StudioOffer, User,
};
use crate::support::blobs;
use crate::support::errors::{OrNotFound, Refusal};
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
    pub version: Value,
    pub kind: crate::models::PublicationKind,
    pub state: PublicationState,
    /// What the request led to, in Studio's words (live, deploying, refused…).
    pub studio_state: Option<StudioState>,
    pub origin: &'static str,
    pub requested_at: Timestamp,
    pub decided_at: Option<Timestamp>,
    pub reason: Option<String>,
    /// For a waiting request: what it changes for the tenant.
    pub summary: Option<ChangeSummary>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Inbox {
    pub waiting: Vec<ReviewRow>,
    pub decided: Vec<ReviewRow>,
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
        waiting_rows.push(row(
            request,
            environment,
            tenant,
            summary,
            Some(StudioState::AwaitingApproval),
        ));
    }
    let mut decided_rows = Vec::new();
    for request in &decided {
        let (Some(tenant), Some(environment)) =
            (tenants.get(&request.tenant_id), environment_of(request.environment_id))
        else {
            continue;
        };
        let state = publication_status::view(request).await?.state;
        decided_rows.push(row(request, environment, tenant, None, Some(state)));
    }
    Ok(Inbox {
        waiting: waiting_rows,
        decided: decided_rows,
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
        version: request.binding["version"].clone(),
        kind: request.kind,
        state: request.state,
        origin: if request.binding["origin"].is_object() {
            "studio_draft"
        } else {
            "offer"
        },
        requested_at: request.created_at,
        decided_at: request.decided_at,
        reason: request.decision_reason.clone(),
        summary,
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
    let changes = studio_review::changes(base.as_ref(), &review);
    Ok((
        ChangeSummary {
            changes,
            page_titles,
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

/// Whether the request still matches what it was bound to, without marking it (approval does).
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Freshness {
    pub current: bool,
    /// The binding members (or the failed check: build, contract, storage, checks) that changed.
    pub changed: Vec<String>,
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
    pub freshness: Option<Freshness>,
    pub decision: Decision,
    pub decided_by: Option<String>,
    pub binding: Value,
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
        Some(freshness(&environment, &tenant, &request).await?)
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
                "tree": page.tree,
            })
        })
        .collect();
    Ok(ReviewDetail {
        request: row(&request, &environment, &tenant, Some(summary), Some(status.state)),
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
    })
}

async fn freshness(
    environment: &Environment,
    tenant: &ExternalTenant,
    request: &PublicationRequest,
) -> laravel::Result<Freshness> {
    let stale = |changed: Vec<String>| Freshness {
        current: false,
        changed,
    };
    let Some(offer) = (match request.offer_id {
        Some(id) => StudioOffer::find(id).await?,
        None => None,
    }) else {
        return Ok(stale(vec!["offer".to_owned()]));
    };
    let subject = match publication_binding::subject(environment, tenant, offer).await {
        Ok(subject) => subject,
        Err(error) => return Ok(stale(vec![failed_check(error)?])),
    };
    Ok(match publication_binding::derive(&subject).await {
        Ok((_, digest)) if digest == request.binding_digest => Freshness {
            current: true,
            changed: Vec::new(),
        },
        Ok((binding, _)) => stale(publication_binding::differences(&request.binding, &binding)),
        Err(error) => stale(vec![failed_check(error)?]),
    })
}

/// The member a refused check stands for, as the approval names it; other errors pass through.
fn failed_check(error: laravel::Error) -> laravel::Result<String> {
    let Some(code) = error.downcast_ref::<Refusal>().map(|refusal| refusal.code) else {
        return Err(error);
    };
    Ok(match code {
        "stale_build" => "build",
        "stale_contract" => "contract",
        "incompatible_storage" => "storage",
        _ => "checks",
    }
    .to_owned())
}
