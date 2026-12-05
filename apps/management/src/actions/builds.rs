//! Queuing builds of an exact draft revision against an environment's active contract.

use laravel::model::create;
use laravel::str::Uuid;
use serde::Serialize;
use serde_json::{Value, json};

use crate::actions::access::{Member, Trace};
use crate::actions::{audit, contracts, drafts, guard_evidence};
use crate::config::registry::Registry;
use crate::models::{Ability, BuildRun, BuildStatus, Environment};
use crate::support::errors::{OrNotFound, RegistryError};
use crate::support::{blobs, digest};

/// What `GET /builds/{id}` reports.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BuildView {
    pub id: Uuid,
    pub state: BuildStatus,
    pub attempts: i64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub artifact_digest: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub report: Option<Value>,
}

/// Queues a build of `feature@revision` against the environment's active contract. A build of
/// the same draft and contract that is queued, running or succeeded is returned instead, unless
/// it succeeded before the feature's current provider suites existed (ADR-0026).
pub async fn queue(
    member: &Member,
    trace: &Trace,
    app: &str,
    feature_slug: &str,
    revision: i64,
    environment_name: &str,
) -> laravel::Result<BuildRun> {
    member.authorize(Ability::StartBuilds)?;
    let application = member.application(app).await?;
    let feature = drafts::find_feature(&application, feature_slug)
        .await?
        .or_missing("feature")?;
    let draft = drafts::revision(&feature, revision).await?.or_missing("draft")?;
    let environment = Environment::query()
        .filter(Environment::application_id.eq(application.id) & Environment::name.eq(environment_name))
        .first()
        .await?
        .ok_or_else(|| RegistryError::invalid("Unknown environment for this application."))?;
    let contract = contracts::active(&environment)
        .await?
        .ok_or_else(|| RegistryError::conflict("The environment has no active contract."))?;

    let input_digest = digest::of_json(&json!({ "source": draft.source_digest, "contract": contract.digest }))?;
    let existing = BuildRun::query()
        .filter(
            BuildRun::draft_id.eq(draft.id)
                & BuildRun::contract_snapshot_id.eq(contract.id)
                & BuildRun::status.is_in([
                    BuildStatus::Queued,
                    BuildStatus::Leased,
                    BuildStatus::Running,
                    BuildStatus::Succeeded,
                ]),
        )
        .order_by(BuildRun::created_at.desc())
        .order_by(BuildRun::id.desc())
        .first()
        .await?;
    if let Some(existing) = existing
        && (existing.status != BuildStatus::Succeeded || guard_evidence::ran_current_suites(&existing).await?)
    {
        return Ok(existing);
    }

    let max_attempts = laravel::config().section::<Registry>().build_max_attempts;
    laravel::db::transaction(async |_| {
        let run = create!(BuildRun {
            application_id: application.id,
            environment_id: Some(environment.id),
            feature_id: Some(feature.id),
            draft_id: Some(draft.id),
            contract_snapshot_id: Some(contract.id),
            input_digest: Some(input_digest.clone()),
            max_attempts,
            requested_by: Some(member.user_id),
        })
        .await?;

        audit::record(
            &member.actor(),
            trace,
            audit::Change {
                action: "build.queued",
                subject_type: "build_run",
                subject_id: run.id.to_string(),
                organization_id: Some(member.organization_id),
                application_id: Some(application.id),
                environment_id: Some(environment.id),
                current: Some(json!({
                    "feature": feature.slug,
                    "revision": draft.revision,
                    "inputDigest": input_digest,
                    "contract": contract.digest,
                })),
                ..Default::default()
            },
        )
        .await?;

        Ok(run)
    })
    .await
}

/// A build of one of the member's applications; 404 for other organizations' builds.
pub async fn find(member: &Member, id: Uuid) -> laravel::Result<BuildRun> {
    member.authorize(Ability::View)?;
    let run = BuildRun::find(id).await?.or_missing("build")?;
    member
        .application_by_id(run.application_id)
        .await?
        .or_missing("build")?;
    Ok(run)
}

pub async fn view(member: &Member, id: Uuid) -> laravel::Result<BuildView> {
    let run = find(member, id).await?;
    let report = match &run.report_digest {
        Some(report) => Some(blobs::get_json(report).await?),
        None => None,
    };
    Ok(BuildView {
        id: run.id,
        state: run.status,
        attempts: run.attempts,
        artifact_digest: run.artifact_digest,
        report,
    })
}

/// A feature's builds, newest first.
pub async fn for_feature(feature_id: Uuid) -> laravel::Result<Vec<BuildRun>> {
    BuildRun::query()
        .filter(BuildRun::feature_id.eq(feature_id))
        .order_by(BuildRun::created_at.desc())
        .limit(100)
        .get()
        .await
}

/// A build's report document, once the worker completed it.
pub async fn report(run: &BuildRun) -> laravel::Result<Option<Value>> {
    match &run.report_digest {
        Some(report) => Ok(Some(blobs::get_json(report).await?)),
        None => Ok(None),
    }
}
