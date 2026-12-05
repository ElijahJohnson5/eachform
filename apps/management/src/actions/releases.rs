//! Approval: a publisher signs exactly the artifact digest a build produced (spec §9, §15).

use eachform_protocol::ArtifactDescriptor;
use laravel::db;
use laravel::model::update;
use laravel::str::Uuid;
use serde_json::{Value, json};

use crate::actions::access::{Actor, Member, Trace};
use crate::actions::{audit, builds, guard_evidence};
use crate::models::{Ability, Artifact, ArtifactFile, BuildStatus};
use crate::services::signer;
use crate::support::errors::{OrNotFound, RegistryError};
use crate::support::{blobs, digest, json};

/// Approves a build's artifact and returns its signed envelope. The digest the publisher saw
/// must equal the build's; approving again returns the same envelope. A guard-bearing artifact
/// needs passing provider evidence first (ADR-0026, [`guard_evidence::require`]); `evidence` are
/// the evidence digests the publisher reviewed, if they quote any. An artifact that is already
/// approved is never re-evaluated, so approvals from before the gate stand.
pub async fn approve(
    member: &Member,
    trace: &Trace,
    build_id: Uuid,
    artifact_digest: &str,
    evidence: &[String],
) -> laravel::Result<Value> {
    member.authorize(Ability::Approve)?;
    digest::require_digest(artifact_digest)?;
    let run = builds::find(member, build_id).await?;
    if run.status != BuildStatus::Succeeded {
        return Err(RegistryError::conflict("Only succeeded builds can be approved."));
    }
    if run.artifact_digest.as_deref() != Some(artifact_digest) {
        return Err(RegistryError::conflict(
            "The digest does not match the build's artifact.",
        ));
    }

    let artifact = Artifact::first_where(Artifact::digest.eq(artifact_digest))
        .await?
        .or_not_found()?;
    sign(
        &Approver::Member(member),
        trace,
        &artifact,
        run.environment_id,
        run.id,
        evidence,
    )
    .await
}

/// Who approves an artifact: a provider publisher, or the publish policy (ADR-0027) as the
/// system actor `policy:<digest>` of the organization.
#[derive(Debug)]
pub enum Approver<'a> {
    Member(&'a Member),
    Policy { actor: Actor, organization_id: Uuid },
}

/// Signs an artifact that is not signed yet and records the approval; an approved artifact
/// returns its envelope unchanged. A guard-bearing artifact needs passing provider evidence for
/// a publisher (ADR-0026) and is refused outright for the policy, which never approves a guard.
pub async fn sign(
    approver: &Approver<'_>,
    trace: &Trace,
    artifact: &Artifact,
    environment_id: Option<Uuid>,
    build_run_id: Uuid,
    evidence: &[String],
) -> laravel::Result<Value> {
    if let Some(envelope) = &artifact.envelope_digest {
        return blobs::get_json(envelope).await;
    }
    match approver {
        Approver::Member(_) => guard_evidence::require(artifact, environment_id, evidence).await?,
        Approver::Policy { .. } => {
            let guarded = artifact.manifest["logic"]
                .as_object()
                .is_some_and(|logic| !logic.is_empty());
            if guarded {
                return Err(RegistryError::conflict(
                    "The publish policy never approves an artifact with guards.",
                ));
            }
        }
    }

    let descriptor: ArtifactDescriptor = json::from_value(artifact.descriptor.clone())?;
    let envelope = signer::resolve().await?.sign(&descriptor)?;
    let envelope_digest = blobs::put(&digest::canonical(&envelope)?).await?;
    let (actor, organization_id, approved_by) = match approver {
        Approver::Member(member) => (member.actor(), member.organization_id, Some(member.user_id)),
        Approver::Policy { actor, organization_id } => (actor.clone(), *organization_id, None),
    };

    db::transaction(async |_| {
        let id = artifact.id;
        db::query!("SELECT id FROM artifacts WHERE id = {id} FOR UPDATE")
            .select_one()
            .await?;
        let mut artifact = Artifact::find(id).await?.or_not_found()?;
        if artifact.is_approved() {
            return Ok(());
        }

        update!(artifact {
            approved_by,
            approved_at: Some(laravel::now().timestamp()),
            envelope_digest: Some(envelope_digest.clone()),
        })
        .await?;

        audit::record(
            &actor,
            trace,
            audit::Change {
                action: "artifact.approved",
                subject_type: "artifact",
                subject_id: artifact.id.to_string(),
                organization_id: Some(organization_id),
                application_id: Some(artifact.application_id),
                environment_id,
                current: Some(json!({
                    "digest": artifact.digest,
                    "version": artifact.version,
                    "buildRunId": build_run_id.to_string(),
                    "evidence": evidence,
                })),
                ..Default::default()
            },
        )
        .await?;
        Ok(())
    })
    .await?;

    let approved = Artifact::find(artifact.id).await?.or_not_found()?;
    blobs::get_json(&approved.envelope_digest.or_not_found()?).await
}

/// A feature's artifacts, newest first.
pub async fn artifacts(feature_id: Uuid) -> laravel::Result<Vec<Artifact>> {
    Artifact::query()
        .filter(Artifact::feature_id.eq(feature_id))
        .order_by(Artifact::created_at.desc())
        .limit(100)
        .get()
        .await
}

/// An artifact of one of the member's applications, by digest; `None` for other organizations'.
pub async fn artifact(
    member: &Member,
    application_id: Uuid,
    artifact_digest: &str,
) -> laravel::Result<Option<Artifact>> {
    member.authorize(Ability::View)?;
    if !digest::is_digest(artifact_digest) {
        return Ok(None);
    }
    member.application_by_id(application_id).await?.or_not_found()?;
    Artifact::query()
        .filter(Artifact::digest.eq(artifact_digest) & Artifact::application_id.eq(application_id))
        .first()
        .await
}

/// An artifact's files (and its build report), by path.
pub async fn files(artifact: &Artifact) -> laravel::Result<Vec<ArtifactFile>> {
    ArtifactFile::query()
        .filter(ArtifactFile::artifact_id.eq(artifact.id))
        .order_by(ArtifactFile::path.asc())
        .get()
        .await
}

/// A JSON file of an artifact (a UI tree, the storage declaration), by path.
pub async fn json_file(artifact: &Artifact, path: &str) -> laravel::Result<Option<Value>> {
    let file = ArtifactFile::query()
        .filter(ArtifactFile::artifact_id.eq(artifact.id) & ArtifactFile::path.eq(path))
        .first()
        .await?;
    match file {
        Some(file) if path.ends_with(".json") => Ok(Some(blobs::get_json(&file.digest).await?)),
        _ => Ok(None),
    }
}
