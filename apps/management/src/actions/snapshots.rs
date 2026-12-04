//! The snapshot publisher (contracts §4, §5; ADR-0008).
//!
//! Every desired-state change writes an outbox message in its own transaction and queues
//! [`PublishSnapshot`](crate::jobs::PublishSnapshot). Delivery locks the environment row,
//! builds the snapshot from the enabled installations and the active contract, and publishes a
//! new signed generation only when the content changed or the previous lease is half spent.
//! `UNIQUE (environment_id, generation)` backs up the lock.

use std::collections::BTreeMap;

use eachform_protocol::utc::format_utc_seconds;
use eachform_protocol::{
    DigestRef, EnvironmentRef, FeatureManifest, InstallationSnapshot, RecordOperation, SnapshotInstallation,
    installation_index_for,
};
use laravel::db;
use laravel::model::{create, update};
use laravel::str::Uuid;
use laravel::time::Timestamp;
use serde_json::{Value, json};

use crate::actions::access::{Actor, Trace};
use crate::actions::{audit, contracts};
use crate::jobs::PublishSnapshot;
use crate::models::{DeploymentSnapshot, DeploymentSnapshotArtifact, Environment, OutboxMessage, PublishReason};
use crate::services::signer::{self, OnlineSigner};
use crate::support::errors::{OrNotFound, RegistryError};
use crate::support::{blobs, digest, json};

pub const PUBLISH_TOPIC: &str = "snapshot.publish";

/// Records that an environment's desired state changed and queues its publication. Call it
/// inside the transaction that made the change: the job is pushed only once that commits.
pub async fn enqueue(environment: &Environment, cause: &str) -> laravel::Result<()> {
    let id = laravel::str::uuid7();
    create!(OutboxMessage {
        id,
        environment_id: environment.id,
        topic: PUBLISH_TOPIC,
        idempotency_key: format!("{PUBLISH_TOPIC}:{id}"),
        payload: json!({ "cause": cause }),
    })
    .await?;

    PublishSnapshot {
        environment_id: environment.id,
    }
    .dispatch()
    .await?;

    Ok(())
}

/// Delivers an environment's pending outbox messages. Running it twice publishes once: the
/// second run finds nothing pending (or unchanged content) and returns `None`.
pub async fn deliver(environment_id: Uuid) -> laravel::Result<Option<DeploymentSnapshot>> {
    db::transaction(async |_| {
        let environment = lock(environment_id).await?;
        let pending = OutboxMessage::query()
            .filter(
                OutboxMessage::environment_id.eq(environment.id)
                    & OutboxMessage::topic.eq(PUBLISH_TOPIC)
                    & OutboxMessage::delivered_at.is_null(),
            )
            .get()
            .await?;
        if pending.is_empty() {
            return Ok(None);
        }

        let published = Box::pin(publish_locked(&environment, PublishReason::Change)).await?;

        update!(OutboxMessage::query().filter(OutboxMessage::id.is_in(pending.iter().map(|m| m.id).collect::<Vec<_>>())) {
            delivered_at: laravel::now().timestamp(),
            attempts += 1,
        })
        .await?;

        Ok(published)
    })
    .await
}

/// Delivers every environment with undelivered messages (a sweep for lost job pushes).
pub async fn deliver_pending() -> laravel::Result<usize> {
    let environments = db::query!(
        "SELECT DISTINCT environment_id FROM outbox_messages WHERE delivered_at IS NULL ORDER BY environment_id"
    )
    .select_as::<Uuid>()
    .await?;

    let mut published = 0;
    for environment_id in environments {
        if deliver(environment_id).await?.is_some() {
            published += 1;
        }
    }
    Ok(published)
}

/// Publishes the environment's current desired state now, unless nothing changed and the
/// newest generation's lease is not yet half spent.
pub async fn publish(environment_id: Uuid, reason: PublishReason) -> laravel::Result<Option<DeploymentSnapshot>> {
    db::transaction(async |_| {
        let environment = lock(environment_id).await?;
        Box::pin(publish_locked(&environment, reason)).await
    })
    .await
}

/// Reissues every environment whose newest snapshot has used half its lease (ADR-0008).
pub async fn reissue_due() -> laravel::Result<Vec<DeploymentSnapshot>> {
    let latest = db::query!(
        "SELECT DISTINCT ON (environment_id) environment_id, issued_at, not_after
         FROM deployment_snapshots ORDER BY environment_id, generation DESC"
    )
    .select_as::<LatestSnapshot>()
    .await?;

    let mut reissued = Vec::new();
    for snapshot in latest.into_iter().filter(|s| is_due(s.issued_at, s.not_after)) {
        if let Some(published) = publish(snapshot.environment_id, PublishReason::Reissue).await? {
            reissued.push(published);
        }
    }
    Ok(reissued)
}

/// The newest generation of an environment.
pub async fn latest(environment: &Environment) -> laravel::Result<Option<DeploymentSnapshot>> {
    DeploymentSnapshot::query()
        .filter(DeploymentSnapshot::environment_id.eq(environment.id))
        .order_by(DeploymentSnapshot::generation.desc())
        .first()
        .await
}

#[derive(Debug, db::FromRow)]
struct LatestSnapshot {
    environment_id: Uuid,
    issued_at: Timestamp,
    not_after: Timestamp,
}

#[derive(Debug, db::FromRow)]
struct InstalledFeature {
    tenant: String,
    feature: String,
    artifact: String,
    artifact_id: Uuid,
    #[db(json)]
    grants: Vec<String>,
    #[db(json)]
    collections: Vec<String>,
    #[db(json)]
    collection_operations: BTreeMap<String, Vec<String>>,
    #[db(json)]
    manifest: Value,
}

/// The signed form of an installation's record-operation grants (ADR-0017): absent when there
/// are none, so a snapshot without them is byte-identical to one signed before the member
/// existed (and the content digest of an unchanged environment stays the same). Operation lists
/// are sorted by name, as the protocol requires.
fn snapshot_operations(
    stored: &BTreeMap<String, Vec<String>>,
) -> laravel::Result<Option<BTreeMap<String, Vec<RecordOperation>>>> {
    let mut granted = BTreeMap::new();
    for (collection, operations) in stored.iter().filter(|(_, operations)| !operations.is_empty()) {
        let mut names = operations.clone();
        names.sort();
        names.dedup();
        let operations = names
            .iter()
            .map(|name| json::from_value::<RecordOperation>(json!(name)))
            .collect::<laravel::Result<Vec<_>>>()?;
        granted.insert(collection.clone(), operations);
    }
    Ok((!granted.is_empty()).then_some(granted))
}

async fn lock(environment_id: Uuid) -> laravel::Result<Environment> {
    let environment = Environment::find(environment_id).await?.or_not_found()?;
    contracts::lock_environment(&environment).await
}

fn is_due(issued_at: Timestamp, not_after: Timestamp) -> bool {
    let half = (not_after.as_second() - issued_at.as_second()) / 2;
    laravel::now().timestamp().as_second() >= issued_at.as_second() + half
}

async fn publish_locked(
    environment: &Environment,
    reason: PublishReason,
) -> laravel::Result<Option<DeploymentSnapshot>> {
    let Some(contract) = contracts::active(environment).await? else {
        tracing::info!(environment = %environment.id, "no active contract; nothing to publish");
        return Ok(None);
    };
    let application = contracts::application_of(environment).await?;
    let installed = installed_features(environment).await?;

    let mut artifacts: Vec<String> = installed.iter().map(|i| i.artifact.clone()).collect();
    artifacts.sort_unstable();
    artifacts.dedup();
    let installations: Vec<SnapshotInstallation> = installed
        .iter()
        .map(|i| {
            Ok(SnapshotInstallation {
                tenant: i.tenant.clone(),
                feature: i.feature.clone(),
                artifact: i.artifact.clone(),
                grants: i.grants.clone(),
                collections: i.collections.clone(),
                collection_operations: snapshot_operations(&i.collection_operations)?,
            })
        })
        .collect::<laravel::Result<_>>()?;
    let environment_ref = EnvironmentRef {
        id: environment.id.to_string(),
        name: environment.name.clone(),
    };
    let content = json!({
        "app": application.slug,
        "environment": environment_ref,
        "contract": { "digest": contract.digest },
        "artifacts": artifacts,
        "installations": installations,
    });
    let content_digest = digest::of_json(&content)?;

    let previous = latest(environment).await?;
    let reason = match &previous {
        Some(previous) if previous.content_digest == content_digest => {
            if !is_due(previous.issued_at, previous.not_after) {
                return Ok(None);
            }
            PublishReason::Reissue
        }
        _ => {
            if reason == PublishReason::Reissue && previous.is_none() {
                return Ok(None);
            }
            PublishReason::Change
        }
    };

    let signer = signer::resolve().await?;
    let generation = environment
        .last_generation
        .max(previous.as_ref().map_or(0, |p| p.generation))
        + 1;
    let issued_at = laravel::now().timestamp().as_second();
    let not_after = lease_end(issued_at, environment.lease_seconds, &signer);

    let snapshot = InstallationSnapshot {
        protocol: 1,
        app: application.slug.clone(),
        environment: environment_ref,
        generation: u64::try_from(generation)?,
        issued_at: utc(issued_at)?,
        not_after: utc(not_after)?,
        contract: DigestRef {
            digest: contract.digest.clone(),
        },
        artifacts,
        installations,
    };
    let snapshot_digest = digest::of_json(&snapshot)?;
    let manifests = installed
        .iter()
        .map(|i| {
            Ok((
                i.artifact.clone(),
                json::from_value::<FeatureManifest>(i.manifest.clone())?,
            ))
        })
        .collect::<laravel::Result<BTreeMap<_, _>>>()?;
    let index = installation_index_for(&snapshot, &manifests)
        .map_err(|error| RegistryError::invalid(format!("Installation index: {error}")))?;

    let snapshot_envelope = signer.sign(&snapshot)?;
    let index_envelope = signer.sign(&index)?;
    let snapshot_envelope_digest = blobs::put(&digest::canonical(&snapshot_envelope)?).await?;
    let index_envelope_digest = blobs::put(&digest::canonical(&index_envelope)?).await?;
    let payload = serde_json::to_value(&snapshot)?;
    let issued_at = Timestamp::from_second(issued_at)?;
    let not_after = Timestamp::from_second(not_after)?;

    let published = create!(DeploymentSnapshot {
        environment_id: environment.id,
        generation,
        reason,
        snapshot_digest: snapshot_digest.as_str(),
        snapshot_envelope_digest,
        index_envelope_digest,
        content_digest,
        contract_digest: contract.digest.as_str(),
        payload,
        issued_at,
        not_after,
    })
    .await?;

    let mut artifact_ids: Vec<Uuid> = installed.iter().map(|i| i.artifact_id).collect();
    artifact_ids.sort_unstable();
    artifact_ids.dedup();
    for artifact_id in artifact_ids {
        create!(DeploymentSnapshotArtifact {
            deployment_snapshot_id: published.id,
            artifact_id,
        })
        .await?;
    }

    let mut environment = environment.clone();
    update!(environment {
        last_generation: generation
    })
    .await?;

    audit::record(
        &Actor::system(),
        &Trace::new(),
        audit::Change {
            action: "snapshot.published",
            subject_type: "deployment_snapshot",
            subject_id: published.id.to_string(),
            organization_id: Some(application.organization_id),
            application_id: Some(application.id),
            environment_id: Some(environment.id),
            previous: previous.map(|p| json!({ "generation": p.generation, "snapshot": p.snapshot_digest })),
            current: Some(json!({
                "generation": generation,
                "snapshot": published.snapshot_digest,
                "reason": reason,
                "installations": installed.len(),
            })),
            ..Default::default()
        },
    )
    .await?;

    Ok(Some(published))
}

async fn installed_features(environment: &Environment) -> laravel::Result<Vec<InstalledFeature>> {
    let id = environment.id;
    let mut installed = db::query!(
        "SELECT t.external_id AS tenant, f.slug AS feature, a.digest AS artifact, a.id AS artifact_id,
                i.grants, i.collections, i.collection_operations, a.manifest
         FROM installations i
         JOIN external_tenants t ON t.id = i.tenant_id
         JOIN features f ON f.id = i.feature_id
         JOIN artifacts a ON a.id = i.artifact_id
         WHERE i.environment_id = {id} AND i.desired_state = 'enabled' AND a.approved_at IS NOT NULL"
    )
    .select_as::<InstalledFeature>()
    .await?;

    installed.sort_by(|a, b| (&a.tenant, &a.feature).cmp(&(&b.tenant, &b.feature)));
    Ok(installed)
}

/// The end of a new generation's lease: `issuedAt` plus the environment's lease, but never past
/// the signing certificate's `notAfter`. Verifiers reject every envelope of an expired
/// certificate, so a longer lease would claim validity nobody can check; clamping keeps
/// publishing (disables and rollbacks included) working up to the certificate's last second,
/// and the shorter lease makes the reissue come sooner.
fn lease_end(issued_at: i64, lease_seconds: i64, signer: &OnlineSigner) -> i64 {
    let lease_end = issued_at + lease_seconds;
    if lease_end > signer.not_after() {
        tracing::warn!(
            key_id = signer.key_id(),
            lease_seconds,
            clamped_to = signer.not_after() - issued_at,
            "the snapshot lease is clamped to the signing certificate's notAfter; renew the certificate"
        );
        signer.not_after()
    } else {
        lease_end
    }
}

fn utc(seconds: i64) -> laravel::Result<String> {
    format_utc_seconds(seconds).ok_or_else(|| RegistryError::invalid("The time is out of range."))
}

/// An environment's newest generations, newest first.
pub async fn recent(environment: &Environment, limit: u64) -> laravel::Result<Vec<DeploymentSnapshot>> {
    DeploymentSnapshot::query()
        .filter(DeploymentSnapshot::environment_id.eq(environment.id))
        .order_by(DeploymentSnapshot::generation.desc())
        .limit(limit)
        .get()
        .await
}

/// The generation that first published a change made at `changed_at`: the oldest of
/// `generations` issued at or after it. `None` while the change awaits publication.
pub fn carried_by(generations: &[DeploymentSnapshot], changed_at: Timestamp) -> Option<i64> {
    generations
        .iter()
        .filter(|snapshot| snapshot.created_at >= changed_at)
        .map(|snapshot| snapshot.generation)
        .min()
}

/// How many desired-state changes of an environment still await publication.
pub async fn pending(environment: &Environment) -> laravel::Result<u64> {
    OutboxMessage::query()
        .filter(
            OutboxMessage::environment_id.eq(environment.id)
                & OutboxMessage::topic.eq(PUBLISH_TOPIC)
                & OutboxMessage::delivered_at.is_null(),
        )
        .count()
        .await
}
