//! The build-worker side of builds (contracts §9): leases, heartbeats, blob uploads and
//! completion. The worker is untrusted: everything it reports is checked against the leased
//! run, and only blobs it uploaded under that lease can become part of an artifact.

use eachform_protocol::{
    ArtifactDescriptor, BlobRef, BuildCompleteRequest, BuildLease, BuildOutcome, BuildReport, ContractBundle, Document,
    FeatureManifest, FeatureStorage, SourceBundle,
};
use laravel::db;
use laravel::model::{create, update};
use laravel::str::{self, Uuid};
use laravel::time::{Dates, Timestamp, ToSpan};
use serde_json::{Value, json};

use crate::actions::access::{Actor, Trace};
use crate::actions::{audit, drafts};
use crate::config::registry::Registry;
use crate::models::{
    Artifact, ArtifactFile, BuildRun, BuildRunBlob, BuildStatus, ContractSnapshot, Feature, FeatureDraft,
    HostApplication,
};
use crate::support::errors::{OrNotFound, RegistryError};
use crate::support::names::Names;
use crate::support::{blobs, digest, json, paths};

pub const MAX_BLOBS_PER_BUILD: i64 = 256;
/// What one build may upload in total: twice the per-blob cap, the same total the build worker
/// collects from a build's output.
pub const MAX_BYTES_PER_BUILD: i64 = 2 * eachform_protocol::MAX_BLOB_BYTES as i64;
pub const MAX_ARTIFACT_FILES: usize = 128;
pub const ARTIFACT_EXTENSIONS: &[&str] = &[".json", ".wasm"];
pub const MAX_COMPLETION_BYTES: usize = 256 * 1024;

/// Claims the oldest queued build, or `None` when there is nothing to do.
pub async fn lease(credential_id: Uuid, worker_id: &str) -> laravel::Result<Option<BuildLease>> {
    if !is_worker_id(worker_id) {
        return Err(RegistryError::invalid("Invalid workerId."));
    }
    expire_stale_leases().await?;

    let lease_seconds = laravel::config().section::<Registry>().build_lease_seconds;
    let token = str::random(44);
    let claimed = db::transaction(async |_| {
        let Some(id) = db::query!(
            "SELECT id FROM build_runs WHERE status = 'queued' AND draft_id IS NOT NULL
             ORDER BY created_at, id LIMIT 1 FOR UPDATE SKIP LOCKED"
        )
        .select_as::<Uuid>()
        .await?
        .into_iter()
        .next() else {
            return Ok(None);
        };

        let mut run = BuildRun::find(id).await?.or_not_found()?;
        let expires = laravel::now().plus(lease_seconds.seconds()).timestamp();
        update!(run {
            status: BuildStatus::Leased,
            attempts += 1,
            lease_token_hash: Some(digest::secret_hash(&token)),
            lease_expires_at: Some(expires),
            worker_id: Some(worker_id.to_owned()),
        })
        .await?;

        record(
            &run,
            Actor::credential(credential_id),
            "build.leased",
            json!({ "attempt": run.attempts, "workerId": worker_id }),
        )
        .await?;
        Ok(Some(run))
    })
    .await?;

    let Some(run) = claimed else {
        return Ok(None);
    };
    let (application, feature, draft, contract) = inputs(&run).await?;

    let source: SourceBundle = json::from_value(drafts::source(&draft).await?)?;
    let contract: ContractBundle = json::from_value(contract.bundle)?;
    Ok(Some(BuildLease {
        build_run_id: run.id.to_string(),
        lease_token: token,
        lease_expires_at: run.lease_expires_at.or_not_found()?.to_string(),
        attempt: u32::try_from(run.attempts)?,
        app: application.slug,
        feature: feature.slug,
        source,
        contract,
    }))
}

/// Extends a live lease. A lost or foreign lease is 409.
pub async fn heartbeat(id: Uuid, lease_token: &str) -> laravel::Result<Timestamp> {
    let lease_seconds = laravel::config().section::<Registry>().build_lease_seconds;
    db::transaction(async |_| {
        let mut run = locked_run(id).await?;
        require_live_lease(&run, lease_token)?;

        let expires = laravel::now().plus(lease_seconds.seconds()).timestamp();
        update!(run {
            lease_expires_at: Some(expires)
        })
        .await?;
        mark_running(&mut run).await?;
        Ok(expires)
    })
    .await
}

/// Stores one output blob under a live lease, checking its digest and the build's quotas.
///
/// The quota is reserved before the blob is written, with one conditional `UPDATE` of the run's
/// counters (security review P3X-6): parallel uploads under one lease each take their share
/// atomically, and the ones that would exceed it are refused. A blob already recorded for the
/// run (a retry) takes no new share. A write that fails gives its share back; one that dies
/// half-way keeps it, which only ever errs towards refusing.
pub async fn upload(id: Uuid, lease_token: &str, blob_digest: &str, bytes: &[u8]) -> laravel::Result<()> {
    digest::require_digest(blob_digest)?;
    let size = i64::try_from(bytes.len())?;
    let run = BuildRun::find(id).await?.or_not_found()?;
    require_live_lease(&run, lease_token)?;

    let recorded = BuildRunBlob::query()
        .filter(BuildRunBlob::build_run_id.eq(id) & BuildRunBlob::digest.eq(blob_digest))
        .exists()
        .await?;
    if !recorded {
        reserve_upload(id, size).await?;
    }
    if let Err(error) = blobs::put_expected(blob_digest, bytes).await {
        if !recorded {
            release_upload(id, size).await?;
        }
        return Err(error);
    }

    let now = laravel::now().timestamp();
    db::transaction(async |_| {
        let mut run = locked_run(id).await?;
        require_live_lease(&run, lease_token)?;
        db::query!(
            "INSERT INTO build_run_blobs (build_run_id, digest, size, created_at, updated_at)
             VALUES ({id}, {blob_digest}, {size}, {now}, {now}) ON CONFLICT (build_run_id, digest) DO NOTHING"
        )
        .insert()
        .await?;
        mark_running(&mut run).await
    })
    .await
}

/// Takes one blob of `size` bytes from the run's upload quota, or refuses (413) when the count
/// or the byte total would exceed it.
async fn reserve_upload(id: Uuid, size: i64) -> laravel::Result<()> {
    let now = laravel::now().timestamp();
    let reserved = db::query!(
        "UPDATE build_runs
         SET upload_count = upload_count + 1, upload_bytes = upload_bytes + {size}, updated_at = {now}
         WHERE id = {id} AND upload_count < {MAX_BLOBS_PER_BUILD}
           AND upload_bytes + {size} <= {MAX_BYTES_PER_BUILD}
         RETURNING id"
    )
    .update_returning_all_as::<Uuid>()
    .await?;
    if reserved.is_empty() {
        return Err(RegistryError::TooLarge("The build's upload quota is used up.".to_owned()).into());
    }
    Ok(())
}

/// Gives back what [`reserve_upload`] took when the blob was not stored.
async fn release_upload(id: Uuid, size: i64) -> laravel::Result<()> {
    db::query!(
        "UPDATE build_runs
         SET upload_count = greatest(upload_count - 1, 0), upload_bytes = greatest(upload_bytes - {size}, 0)
         WHERE id = {id}"
    )
    .update()
    .await?;
    Ok(())
}

/// Completes a build. Succeeded builds become an (unapproved) artifact once the descriptor and
/// every blob it names check out. Repeating a completion is a no-op; contradicting one is 409.
pub async fn complete(id: Uuid, bytes: &[u8]) -> laravel::Result<()> {
    let completion: BuildCompleteRequest = json::document(bytes, MAX_COMPLETION_BYTES)?;
    let run = BuildRun::find(id).await?.or_not_found()?;
    require_lease_token(&run, &completion.lease_token)?;

    if run.status.is_terminal() {
        return repeated_completion(&run, &completion);
    }
    require_live_lease(&run, &completion.lease_token)?;
    require_uploaded(&run, &completion.report).await?;
    let report: BuildReport = eachform_protocol::decode(&blobs::get(&completion.report.digest).await?)
        .map_err(|error| RegistryError::invalid(format!("Report: {error}")))?;
    if report.outcome != completion.outcome {
        return Err(RegistryError::invalid(
            "The report's outcome must match the completion's outcome.",
        ));
    }

    // The protocol's semantic stage already tied `descriptor` to the outcome.
    match (&completion.outcome, &completion.descriptor) {
        (BuildOutcome::Succeeded, Some(descriptor)) => {
            let artifact = verify_descriptor(&run, descriptor, &completion.report).await?;
            finish(id, &completion, Some(artifact)).await
        }
        (BuildOutcome::Failed, None) => finish(id, &completion, None).await,
        _ => Err(RegistryError::invalid(
            "A succeeded build has a descriptor and a failed one none.",
        )),
    }
}

/// Requeues runs whose lease ran out, or expires them after `max_attempts` leases.
pub async fn expire_stale_leases() -> laravel::Result<usize> {
    let now = laravel::now().timestamp();
    let expired = db::query!(
        "UPDATE build_runs
         SET status = CASE WHEN attempts >= max_attempts THEN 'expired' ELSE 'queued' END,
             finished_at = CASE WHEN attempts >= max_attempts THEN {now} ELSE NULL END,
             lease_token_hash = NULL, lease_expires_at = NULL, worker_id = NULL, updated_at = {now}
         WHERE status IN ('leased', 'running') AND lease_expires_at < {now}
         RETURNING id"
    )
    .update_returning_all_as::<Uuid>()
    .await?;

    for id in &expired {
        let run = BuildRun::find(*id).await?.or_not_found()?;
        let action = if run.status == BuildStatus::Expired {
            "build.expired"
        } else {
            "build.requeued"
        };
        record(&run, Actor::system(), action, json!({ "attempts": run.attempts })).await?;
    }
    Ok(expired.len())
}

async fn inputs(run: &BuildRun) -> laravel::Result<(HostApplication, Feature, FeatureDraft, ContractSnapshot)> {
    Ok((
        HostApplication::find(run.application_id).await?.or_not_found()?,
        Feature::find(run.feature_id.or_not_found()?).await?.or_not_found()?,
        FeatureDraft::find(run.draft_id.or_not_found()?).await?.or_not_found()?,
        ContractSnapshot::find(run.contract_snapshot_id.or_not_found()?)
            .await?
            .or_not_found()?,
    ))
}

async fn locked_run(id: Uuid) -> laravel::Result<BuildRun> {
    db::query!("SELECT id FROM build_runs WHERE id = {id} FOR UPDATE")
        .select_one()
        .await?
        .or_not_found()?;
    BuildRun::find(id).await?.or_not_found()
}

fn require_lease_token(run: &BuildRun, lease_token: &str) -> laravel::Result<()> {
    let hash = digest::secret_hash(lease_token);
    match &run.lease_token_hash {
        Some(stored) if digest::constant_time_eq(stored, &hash) => Ok(()),
        _ => Err(RegistryError::conflict("The lease was lost.")),
    }
}

fn require_live_lease(run: &BuildRun, lease_token: &str) -> laravel::Result<()> {
    require_lease_token(run, lease_token)?;
    let live = run.status.holds_lease()
        && run
            .lease_expires_at
            .is_some_and(|expires| expires > laravel::now().timestamp());
    if live {
        Ok(())
    } else {
        Err(RegistryError::conflict("The lease was lost."))
    }
}

async fn mark_running(run: &mut BuildRun) -> laravel::Result<()> {
    if run.status == BuildStatus::Leased {
        update!(run {
            status: BuildStatus::Running,
            started_at: Some(laravel::now().timestamp()),
        })
        .await?;
    }
    Ok(())
}

fn repeated_completion(run: &BuildRun, completion: &BuildCompleteRequest) -> laravel::Result<()> {
    let same_outcome = matches!(
        (run.status, completion.outcome),
        (BuildStatus::Succeeded, BuildOutcome::Succeeded) | (BuildStatus::Failed, BuildOutcome::Failed)
    );
    let same_report = run.report_digest.as_deref() == Some(completion.report.digest.as_str());
    let same_artifact = match &completion.descriptor {
        Some(descriptor) => run.artifact_digest == Some(digest::of_json(descriptor)?),
        None => run.artifact_digest.is_none(),
    };
    if same_outcome && same_report && same_artifact {
        Ok(())
    } else {
        Err(RegistryError::conflict("The build was already completed differently."))
    }
}

async fn require_uploaded(run: &BuildRun, blob: &BlobRef) -> laravel::Result<()> {
    digest::require_digest(&blob.digest)?;
    let uploaded = BuildRunBlob::query()
        .filter(
            BuildRunBlob::build_run_id.eq(run.id)
                & BuildRunBlob::digest.eq(blob.digest.as_str())
                & BuildRunBlob::size.eq(i64::try_from(blob.size)?),
        )
        .exists()
        .await?;
    if uploaded {
        Ok(())
    } else {
        Err(RegistryError::invalid(format!(
            "{} was not uploaded for this build with that size.",
            blob.digest
        )))
    }
}

/// Everything the artifact will be, checked against the leased run.
struct VerifiedArtifact {
    digest: String,
    descriptor: ArtifactDescriptor,
    manifest: Value,
    collections: Names,
}

/// The management checks on top of the protocol's `artifact-descriptor` stages: the descriptor
/// belongs to the leased run, every file was uploaded under it, and the manifest is a valid
/// feature manifest whose files are the descriptor's.
async fn verify_descriptor(
    run: &BuildRun,
    descriptor: &ArtifactDescriptor,
    report: &BlobRef,
) -> laravel::Result<VerifiedArtifact> {
    let (application, feature, draft, contract) = inputs(run).await?;
    let invalid = |message: &str| Err(RegistryError::invalid(format!("Descriptor: {message}")));
    if descriptor.app != application.slug || descriptor.feature != feature.slug {
        return invalid("app and feature must match the leased build");
    }
    if descriptor.source.digest != draft.source_digest || descriptor.contract.digest != contract.digest {
        return invalid("source and contract must match the leased build's inputs");
    }
    if descriptor.build.build_run_id != run.id.to_string() || &descriptor.build.report != report {
        return invalid("build must name this run and its report");
    }
    if descriptor.files.is_empty() || descriptor.files.len() > MAX_ARTIFACT_FILES {
        return invalid("files must list 1 to 128 files");
    }
    for (path, blob) in &descriptor.files {
        if !paths::is_bundle_path(path, 4, ARTIFACT_EXTENSIONS) {
            return invalid("files has an invalid path");
        }
        require_uploaded(run, blob).await?;
    }

    let manifest_ref = BlobRef {
        digest: descriptor.manifest.digest.clone(),
        size: descriptor.manifest.size,
    };
    if descriptor.manifest.path != "manifest.json" || descriptor.files.get("manifest.json") != Some(&manifest_ref) {
        return invalid("manifest must be files[\"manifest.json\"]");
    }

    let manifest_bytes = blobs::get(&manifest_ref.digest).await?;
    let manifest_value = json::protocol_document(Document::FeatureManifest, &manifest_bytes)?;
    let manifest: FeatureManifest = json::from_value(manifest_value.clone())?;
    if manifest.id != feature.slug || manifest.version != descriptor.version {
        return invalid("the manifest's id and version must match the descriptor");
    }
    let mut refs: Vec<&eachform_protocol::FileRef> = manifest
        .ui
        .values()
        .chain(manifest.logic.values())
        .chain(manifest.pages.values().map(|page| &page.ui))
        .collect();
    refs.extend(manifest.storage.iter());
    refs.extend(manifest.tests.iter());
    for file in refs {
        if descriptor.files.get(&file.path).map(|blob| &blob.digest) != Some(&file.digest) {
            return invalid("every manifest file must be in files with the same digest");
        }
    }

    let collections = match &manifest.storage {
        Some(storage) => {
            let bytes = blobs::get(&storage.digest).await?;
            let value = json::protocol_document(Document::FeatureStorage, &bytes)?;
            let storage: FeatureStorage = json::from_value(value)?;
            Names::new(storage.collections.into_keys())
        }
        None => Names::default(),
    };

    Ok(VerifiedArtifact {
        digest: digest::of_json(descriptor)?,
        descriptor: descriptor.clone(),
        manifest: manifest_value,
        collections,
    })
}

async fn finish(
    id: Uuid,
    completion: &BuildCompleteRequest,
    artifact: Option<VerifiedArtifact>,
) -> laravel::Result<()> {
    db::transaction(async |_| {
        let mut run = locked_run(id).await?;
        if run.status.is_terminal() {
            return repeated_completion(&run, completion);
        }
        require_live_lease(&run, &completion.lease_token)?;

        let now = laravel::now().timestamp();
        match &artifact {
            None => {
                update!(run {
                    status: BuildStatus::Failed,
                    report_digest: Some(completion.report.digest.clone()),
                    lease_expires_at: None::<Timestamp>,
                    finished_at: Some(now),
                })
                .await?;
                record(
                    &run,
                    Actor::system(),
                    "build.failed",
                    json!({ "report": completion.report.digest }),
                )
                .await
            }
            Some(verified) => {
                let descriptor = &verified.descriptor;
                if Artifact::query()
                    .filter(Artifact::digest.eq(verified.digest.as_str()))
                    .exists()
                    .await?
                {
                    return Err(RegistryError::conflict("An artifact with this digest already exists."));
                }
                let created = create!(Artifact {
                    digest: verified.digest.as_str(),
                    application_id: run.application_id,
                    feature_id: run.feature_id.or_not_found()?,
                    build_run_id: run.id,
                    version: descriptor.version.as_str(),
                    source_digest: descriptor.source.digest.as_str(),
                    contract_digest: descriptor.contract.digest.as_str(),
                    descriptor: serde_json::to_value(descriptor)?,
                    manifest: verified.manifest.clone(),
                    collections: verified.collections.clone(),
                })
                .await?;
                let report_file = ("build/report.json".to_owned(), completion.report.clone());
                for (path, blob) in descriptor
                    .files
                    .iter()
                    .map(|(p, b)| (p.clone(), b.clone()))
                    .chain([report_file])
                {
                    create!(ArtifactFile {
                        artifact_id: created.id,
                        path,
                        digest: blob.digest,
                        size: i64::try_from(blob.size)?,
                    })
                    .await?;
                }

                update!(run {
                    status: BuildStatus::Succeeded,
                    artifact_digest: Some(verified.digest.clone()),
                    report_digest: Some(completion.report.digest.clone()),
                    lease_expires_at: None::<Timestamp>,
                    finished_at: Some(now),
                })
                .await?;
                record(
                    &run,
                    Actor::system(),
                    "build.succeeded",
                    json!({ "artifact": verified.digest }),
                )
                .await
            }
        }
    })
    .await
}

async fn record(run: &BuildRun, actor: Actor, action: &str, current: Value) -> laravel::Result<()> {
    let application = HostApplication::find(run.application_id).await?.or_not_found()?;
    audit::record(
        &actor,
        &Trace::new(),
        audit::Change {
            action,
            subject_type: "build_run",
            subject_id: run.id.to_string(),
            organization_id: Some(application.organization_id),
            application_id: Some(application.id),
            environment_id: run.environment_id,
            current: Some(current),
            ..Default::default()
        },
    )
    .await?;
    Ok(())
}

fn is_worker_id(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= 128
        && id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b':' | b'-'))
}
