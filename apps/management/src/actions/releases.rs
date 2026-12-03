//! Approval: a publisher signs exactly the artifact digest a build produced (spec §9, §15).

use adaptive_protocol::ArtifactDescriptor;
use laravel::db;
use laravel::model::update;
use laravel::str::Uuid;
use serde_json::{Value, json};

use crate::actions::access::{Member, Trace};
use crate::actions::{audit, builds};
use crate::models::{Ability, Artifact, BuildStatus};
use crate::services::signer;
use crate::support::errors::{OrNotFound, RegistryError};
use crate::support::{blobs, digest, json};

/// Approves a build's artifact and returns its signed envelope. The digest the publisher saw
/// must equal the build's; approving again returns the same envelope.
pub async fn approve(member: &Member, trace: &Trace, build_id: Uuid, artifact_digest: &str) -> laravel::Result<Value> {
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
    if let Some(envelope) = &artifact.envelope_digest {
        return blobs::get_json(envelope).await;
    }

    let descriptor: ArtifactDescriptor = json::from_value(artifact.descriptor.clone())?;
    let envelope = signer::resolve().await?.sign(&descriptor)?;
    let envelope_digest = blobs::put(&digest::canonical(&envelope)?).await?;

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
            approved_by: Some(member.user_id),
            approved_at: Some(laravel::now().timestamp()),
            envelope_digest: Some(envelope_digest.clone()),
        })
        .await?;

        audit::record(
            &member.actor(),
            trace,
            audit::Change {
                action: "artifact.approved",
                subject_type: "artifact",
                subject_id: artifact.id.to_string(),
                organization_id: Some(member.organization_id),
                application_id: Some(artifact.application_id),
                environment_id: run.environment_id,
                current: Some(json!({
                    "digest": artifact.digest,
                    "version": artifact.version,
                    "buildRunId": run.id.to_string(),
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
