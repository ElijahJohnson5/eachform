//! Keeping approved artifacts verifiable (ADR-0008 "Artifact envelopes outlive certificates").
//! An artifact envelope is verified at the time of use (every sync, every runtime restart)
//! under the online certificate embedded in it, and online certificates last at most 400 days
//! (ADR-0010). So every artifact an installation names, or a retained generation contains, must
//! be served with an envelope whose certificate is currently valid.
//!
//! Re-signing keeps that invariant: when the online key or its certificate changes, each such
//! artifact is signed again under the current certificate. The object digest (the descriptor's
//! digest, which snapshots, installations and approvals reference) is unchanged; only the
//! envelope is new. The approval envelope stays on the artifact (immutable); each re-signature
//! is an append-only `artifact_signatures` row, audited, and the newest is what runtimes are
//! served. Runtimes fetch an artifact envelope again when their cached one no longer verifies or
//! its certificate ends within 14 days, and keep whichever verifies and ends later.

use eachform_protocol::ArtifactDescriptor;
use eachform_protocol::signature::{KeyCertificate, SignedEnvelope};
use eachform_protocol::utc::{UnixSeconds, parse_utc_seconds};
use laravel::db;
use laravel::str::Uuid;
use serde_json::json;

use crate::actions::access::{Actor, Trace};
use crate::actions::audit;
use crate::config::registry::Registry;
use crate::models::{Artifact, ArtifactSignature, HostApplication};
use crate::services::signer::{self, OnlineSigner};
use crate::support::errors::OrNotFound;
use crate::support::{blobs, digest, json};

/// One re-signed artifact.
#[derive(Debug)]
pub struct Resigned {
    pub digest: String,
    pub previous_envelope: String,
    pub envelope: String,
}

/// The envelope runtimes are served for an approved artifact: its newest re-signature, else its
/// approval envelope.
pub async fn current_envelope(artifact: &Artifact) -> laravel::Result<Option<String>> {
    let newest = ArtifactSignature::query()
        .filter(ArtifactSignature::artifact_id.eq(artifact.id))
        .order_by(ArtifactSignature::id.desc())
        .first()
        .await?;
    Ok(newest
        .map(|signature| signature.envelope_digest)
        .or_else(|| artifact.envelope_digest.clone()))
}

/// Re-signs every referenced approved artifact whose current envelope was not made under the
/// configured online key and certificate.
pub async fn resign_due() -> laravel::Result<Vec<Resigned>> {
    let signer = signer::resolve().await?;
    resign_with(&signer).await
}

/// [`resign_due`] with an explicit signer.
///
/// An envelope is due when its certificate is not the signer's (another key, or the same key
/// certified again). One under the signer's own certificate is never due, even close to its
/// end: signing again under the same certificate would not help, so the signer's expiry warning
/// asks for a new certificate instead.
pub async fn resign_with(signer: &OnlineSigner) -> laravel::Result<Vec<Resigned>> {
    let mut resigned = Vec::new();
    for id in referenced().await? {
        let artifact = Artifact::find(id).await?.or_not_found()?;
        let Some(previous) = current_envelope(&artifact).await? else {
            continue;
        };
        let envelope: SignedEnvelope = json::from_value(blobs::get_json(&previous).await?)?;
        let was = signed_under(&envelope);
        if was
            .as_ref()
            .is_some_and(|(key_id, not_after)| key_id == signer.key_id() && *not_after == signer.not_after())
        {
            continue;
        }
        resigned.push(resign(signer, &artifact, previous, was).await?);
    }
    Ok(resigned)
}

/// The key id and certificate end an envelope was signed under (`None` without a readable
/// certificate, which makes it due).
pub fn signed_under(envelope: &SignedEnvelope) -> Option<(String, UnixSeconds)> {
    let certificate = envelope.certificate.as_ref()?;
    let certificate: KeyCertificate =
        serde_json::from_value(serde_json::Value::Object(certificate.payload.clone())).ok()?;
    let not_after = parse_utc_seconds(&certificate.not_after)?;
    Some((certificate.key_id, not_after))
}

async fn resign(
    signer: &OnlineSigner,
    artifact: &Artifact,
    previous: String,
    was: Option<(String, UnixSeconds)>,
) -> laravel::Result<Resigned> {
    let descriptor: ArtifactDescriptor = json::from_value(artifact.descriptor.clone())?;
    let envelope = signer.sign(&descriptor)?;
    let envelope_digest = blobs::put(&digest::canonical(&envelope)?).await?;
    let application = HostApplication::find(artifact.application_id).await?.or_not_found()?;
    let (artifact_id, key_id, not_after) = (artifact.id, signer.key_id().to_owned(), signer.not_after());
    let now = laravel::now().timestamp();

    db::transaction(async |_| {
        db::query!(
            "INSERT INTO artifact_signatures (artifact_id, envelope_digest, key_id, not_after, created_at, updated_at)
             VALUES ({artifact_id}, {envelope_digest}, {key_id}, {not_after}, {now}, {now})
             ON CONFLICT (artifact_id, envelope_digest) DO NOTHING"
        )
        .insert()
        .await?;
        audit::record(
            &Actor::system(),
            &Trace::new(),
            audit::Change {
                action: "artifact.resigned",
                subject_type: "artifact",
                subject_id: artifact_id.to_string(),
                organization_id: Some(application.organization_id),
                application_id: Some(application.id),
                previous: Some(json!({
                    "envelope": previous,
                    "keyId": was.as_ref().map(|(key, _)| key),
                    "notAfter": was.as_ref().map(|(_, end)| end),
                })),
                current: Some(json!({
                    "digest": artifact.digest,
                    "envelope": envelope_digest,
                    "keyId": key_id,
                    "notAfter": not_after,
                })),
                reason: Some("the online key or certificate changed".to_owned()),
                ..Default::default()
            },
        )
        .await?;
        Ok(())
    })
    .await?;

    Ok(Resigned {
        digest: artifact.digest.clone(),
        previous_envelope: previous,
        envelope: envelope_digest,
    })
}

/// Approved artifacts an installation names (current or previous) or a retained generation of
/// any environment contains.
async fn referenced() -> laravel::Result<Vec<Uuid>> {
    let keep = laravel::config().section::<Registry>().retained_generations.max(1);
    db::query!(
        "SELECT a.id FROM artifacts a
         WHERE a.envelope_digest IS NOT NULL AND (
            a.id IN (SELECT artifact_id FROM installations)
            OR a.id IN (SELECT previous_artifact_id FROM installations WHERE previous_artifact_id IS NOT NULL)
            OR a.id IN (
                SELECT sa.artifact_id FROM deployment_snapshot_artifacts sa
                JOIN deployment_snapshots s ON s.id = sa.deployment_snapshot_id
                WHERE s.generation > (
                    SELECT max(s2.generation) FROM deployment_snapshots s2
                    WHERE s2.environment_id = s.environment_id
                ) - {keep}
            )
         )
         ORDER BY a.created_at"
    )
    .select_as::<Uuid>()
    .await
}
