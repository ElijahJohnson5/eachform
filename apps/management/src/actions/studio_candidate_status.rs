//! What became of a Studio draft build (ADR-0024). When its tenant-scoped build run finishes, the
//! candidate settles once: a succeeded build whose artifact carries the draft's manifest digest
//! and accepts the feature's synthetic preview fixtures becomes an offer to that tenant only (the
//! publication flow of ADR-0020 takes it from there); anything else fails with a reason the
//! tenant admin can act on.

use eachform_protocol::{BuildReport, Severity};
use laravel::db;
use laravel::model::{create, update};
use serde_json::{Value, json};

use crate::actions::{publication_status, revision_contents, studio_offers};
use crate::models::{
    Artifact, BuildRun, BuildStatus, CandidateState, ContractSnapshot, Feature, PublicationRequest, StudioCandidate,
    StudioConversation, StudioOffer,
};
use crate::support::blobs;
use crate::support::errors::{OrNotFound, RegistryError};

/// Candidates a conversation view shows (newest first).
const SHOWN: u64 = 5;

enum Outcome {
    Building,
    Ready(Box<Artifact>),
    Failed(&'static str, String),
}

async fn outcome(candidate: &StudioCandidate, run: &BuildRun) -> laravel::Result<Outcome> {
    let draft = candidate.draft_version;
    match run.status {
        BuildStatus::Succeeded => built(candidate, run).await,
        BuildStatus::Failed => Ok(Outcome::Failed(
            "build_failed",
            format!(
                "The build of draft {draft} failed: {}. Nothing was offered or installed; change the draft and build it again.",
                failure_of(run).await?
            ),
        )),
        BuildStatus::Expired | BuildStatus::Cancelled => Ok(Outcome::Failed(
            "build_unavailable",
            format!(
                "The build of draft {draft} did not finish. Nothing was offered or installed; build it again, and ask your FieldOps provider if it keeps failing."
            ),
        )),
        BuildStatus::Queued | BuildStatus::Leased | BuildStatus::Running => Ok(Outcome::Building),
    }
}

/// The first error the build report names.
async fn failure_of(run: &BuildRun) -> laravel::Result<String> {
    let Some(report) = &run.report_digest else {
        return Ok("no report".to_owned());
    };
    let report: BuildReport = eachform_protocol::decode(&blobs::get(report).await?)
        .map_err(|error| RegistryError::invalid(error.to_string()))?;
    Ok(report
        .diagnostics
        .iter()
        .find(|diagnostic| diagnostic.severity == Severity::Error)
        .map_or_else(
            || "the build did not pass validation".to_owned(),
            |diagnostic| format!("{} ({})", diagnostic.message, diagnostic.code),
        ))
}

async fn built(candidate: &StudioCandidate, run: &BuildRun) -> laravel::Result<Outcome> {
    let artifact = Artifact::first_where(Artifact::digest.eq(run.artifact_digest.as_deref().or_not_found()?))
        .await?
        .or_not_found()?;
    if artifact.scope_tenant_id != Some(candidate.tenant_id)
        || artifact.descriptor["manifest"]["digest"] != json!(candidate.manifest_digest)
    {
        return Ok(Outcome::Failed(
            "manifest_mismatch",
            "The build is not the draft you reviewed (its manifest differs). Nothing was offered; build the draft again."
                .to_owned(),
        ));
    }
    let feature = Feature::find(candidate.feature_id).await?.or_not_found()?;
    let contract = ContractSnapshot::find(run.contract_snapshot_id.or_not_found()?)
        .await?
        .or_not_found()?;
    let contents = revision_contents::load(&artifact).await?;
    let fixtures = blobs::get_json(&candidate.fixtures_digest).await?;
    match studio_offers::check_fixtures(&fixtures, &feature.slug, &contents, &contract.bundle) {
        Ok(_) => Ok(Outcome::Ready(Box::new(artifact))),
        Err(error) => match error.downcast_ref::<RegistryError>() {
            Some(RegistryError::Invalid(message)) => Ok(Outcome::Failed(
                "fixtures_rejected",
                format!(
                    "The build of draft {} does not accept FieldOps' sample data, so it cannot be shown as a tested preview or published ({message}). Change the draft and build it again.",
                    candidate.draft_version
                ),
            )),
            _ => Err(error),
        },
    }
}

/// Settles a building candidate whose build finished (once; concurrent readers agree).
pub async fn settle(candidate: StudioCandidate) -> laravel::Result<StudioCandidate> {
    if candidate.state != CandidateState::Building {
        return Ok(candidate);
    }
    let run = BuildRun::find(candidate.build_run_id).await?.or_not_found()?;
    let decided = outcome(&candidate, &run).await?;
    if matches!(decided, Outcome::Building) {
        return Ok(candidate);
    }
    Box::pin(db::transaction(async |_| {
        let id = candidate.id;
        db::query!("SELECT id FROM studio_candidates WHERE id = {id} FOR UPDATE")
            .select_one()
            .await?;
        let mut current = StudioCandidate::find(id).await?.or_not_found()?;
        if current.state != CandidateState::Building {
            return Ok(current);
        }
        match &decided {
            Outcome::Ready(artifact) => {
                create!(StudioOffer {
                    id: laravel::str::uuid7(),
                    environment_id: current.environment_id,
                    feature_id: current.feature_id,
                    build_run_id: run.id,
                    artifact_id: artifact.id,
                    version: artifact.version.as_str(),
                    fixtures_digest: current.fixtures_digest.as_str(),
                    catalog_digest: Some(current.catalog_digest.clone()),
                    tenant_id: Some(current.tenant_id),
                    candidate_id: Some(current.id),
                })
                .await?;
                update!(current {
                    state: CandidateState::Ready
                })
                .await?;
            }
            Outcome::Failed(code, message) => {
                update!(current {
                    state: CandidateState::Failed,
                    failure_code: Some((*code).to_owned()),
                    failure_message: Some(message.clone()),
                })
                .await?;
            }
            Outcome::Building => {}
        }
        Ok(current)
    }))
    .await
}

/// The offer a ready candidate became.
pub async fn offer_of(candidate: &StudioCandidate) -> laravel::Result<Option<StudioOffer>> {
    StudioOffer::query()
        .filter(StudioOffer::candidate_id.eq(candidate.id))
        .first()
        .await
}

/// One candidate as Studio shows it, with the newest publication request for its build.
pub async fn view(candidate: &StudioCandidate) -> laravel::Result<Value> {
    let run = BuildRun::find(candidate.build_run_id).await?.or_not_found()?;
    let offer = offer_of(candidate).await?;
    let publication = match &offer {
        Some(offer) => {
            let request = PublicationRequest::query()
                .filter(
                    PublicationRequest::offer_id.eq(offer.id) & PublicationRequest::tenant_id.eq(candidate.tenant_id),
                )
                .order_by(PublicationRequest::created_at.desc())
                .first()
                .await?;
            match request {
                Some(request) => json!(publication_status::view(&request).await?),
                None => Value::Null,
            }
        }
        None => Value::Null,
    };
    Ok(json!({
        "id": candidate.id,
        "draftVersion": candidate.draft_version,
        "planDigest": candidate.plan_digest,
        "manifestDigest": candidate.manifest_digest,
        "state": candidate.state,
        "build": { "id": run.id, "state": run.status },
        "artifactDigest": run.artifact_digest,
        "reportDigest": run.report_digest,
        "offer": offer.map(|offer| offer.id),
        "reason": candidate.failure_message,
        "code": candidate.failure_code,
        "requestedAt": candidate.created_at,
        "publication": publication,
    }))
}

/// The newest candidates of a conversation, settled.
pub async fn for_conversation(conversation: &StudioConversation) -> laravel::Result<Vec<Value>> {
    let candidates = StudioCandidate::query()
        .filter(StudioCandidate::conversation_id.eq(conversation.id))
        .order_by(StudioCandidate::created_at.desc())
        .limit(SHOWN)
        .get()
        .await?;
    let mut views = Vec::new();
    for candidate in candidates {
        let candidate = settle(candidate).await?;
        views.push(view(&candidate).await?);
    }
    Ok(views)
}
