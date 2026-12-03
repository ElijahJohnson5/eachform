//! What runtimes pull and report (contracts §6). A runtime credential reaches only its own
//! environment, and only objects that environment's retained snapshots reference.

use adaptive_protocol::signature::SignedEnvelope;
use adaptive_protocol::utc::parse_utc_seconds;
use adaptive_protocol::{RuntimeAck, RuntimeState as AckState};
use laravel::db;
use laravel::model::{create, update};
use laravel::str::Uuid;
use laravel::time::Timestamp;
use serde_json::{Value, json};

use crate::actions::access::{Actor, Trace};
use crate::actions::{artifact_signatures, audit, contracts, snapshots};
use crate::config::registry::Registry;
use crate::models::{
    Artifact, Credential, CredentialKind, DeploymentSnapshot, Environment, RuntimeInstance, RuntimeState,
};
use crate::support::errors::{OrNotFound, RegistryError};
use crate::support::{blobs, digest, json};

pub const MAX_ACK_BYTES: usize = 16 * 1024;
const MAX_INSTANCE_ID: usize = 128;

/// Runtime instances one credential may register (security review P3X-7). A credential usually
/// serves one deployment of a few replicas; 16 leaves room for rolling deploys and scaling, and
/// bounds how many rows (and audit events) a leaked or misused credential can create.
pub const MAX_INSTANCES_PER_CREDENTIAL: usize = 16;

/// An instance not seen for this long is gone: runtimes ack at least every 300 s, so three
/// missed heartbeats. When a credential is at its cap, a new instance replaces the stalest
/// instance only if that one is stale; a live instance is never pushed out.
pub const STALE_INSTANCE_SECONDS: i64 = 900;

/// The newest signed generation: snapshot and index envelopes (the `runtime-sync-response`
/// members), and the ETag (the snapshot envelope's digest).
#[derive(Debug)]
pub struct Latest {
    pub etag: String,
    pub snapshot: SignedEnvelope,
    pub index: SignedEnvelope,
}

/// What an ack records, after the protocol's `runtime-ack` checks.
struct Ack {
    instance_id: String,
    runtime_version: String,
    state: RuntimeState,
    active_generation: Option<i64>,
    active_snapshot: Option<String>,
    previous_generation: Option<i64>,
    last_error: Option<Value>,
    error_code: Option<String>,
    kill_switch: Option<Value>,
    observed_at: Timestamp,
}

/// The environment a runtime credential is bound to.
pub async fn environment_of(credential: &Credential) -> laravel::Result<Environment> {
    match (credential.kind, credential.environment_id) {
        (CredentialKind::Runtime, Some(id)) => Environment::find(id).await?.or_not_found(),
        _ => Err(RegistryError::Forbidden("Only runtime credentials can sync.").into()),
    }
}

pub async fn latest(environment: &Environment) -> laravel::Result<Option<Latest>> {
    let Some(snapshot) = snapshots::latest(environment).await? else {
        return Ok(None);
    };
    Ok(Some(Latest {
        etag: snapshot.snapshot_envelope_digest.clone(),
        snapshot: envelope(&snapshot.snapshot_envelope_digest).await?,
        index: envelope(&snapshot.index_envelope_digest).await?,
    }))
}

/// A signed artifact envelope (its newest re-signature, else the approval envelope), only if a
/// retained generation of this environment installs it.
pub async fn artifact(environment: &Environment, artifact_digest: &str) -> laravel::Result<Value> {
    digest::require_digest(artifact_digest)?;
    let retained = retained(environment).await?;
    let artifact = db::query!(
        "SELECT a.id FROM artifacts a
         JOIN deployment_snapshot_artifacts sa ON sa.artifact_id = a.id
         WHERE a.digest = {artifact_digest} AND sa.deployment_snapshot_id IN ({...retained})
         LIMIT 1"
    )
    .select_as::<Uuid>()
    .await?
    .into_iter()
    .next()
    .or_not_found()?;
    let artifact = Artifact::find(artifact).await?.or_not_found()?;
    blobs::get_json(&artifact_signatures::current_envelope(&artifact).await?.or_not_found()?).await
}

/// Blob bytes, only if a retained generation's artifacts or contract reference them.
pub async fn blob(environment: &Environment, blob_digest: &str) -> laravel::Result<Vec<u8>> {
    digest::require_digest(blob_digest)?;
    let retained = retained(environment).await?;
    let referenced = db::query!(
        "SELECT 1 FROM artifact_files f
         JOIN deployment_snapshot_artifacts sa ON sa.artifact_id = f.artifact_id
         WHERE f.digest = {blob_digest} AND sa.deployment_snapshot_id IN ({...retained})
         UNION ALL
         SELECT 1 FROM deployment_snapshots s
         WHERE s.contract_digest = {blob_digest} AND s.id IN ({...retained})
         LIMIT 1"
    )
    .select()
    .await?;
    if referenced.is_empty() {
        return Err(RegistryError::not_found());
    }
    blobs::get(blob_digest).await
}

/// Records a runtime's acknowledgement and, when it names one of this environment's
/// generations, the observed artifact of each installation in it.
pub async fn ack(environment: &Environment, credential: &Credential, bytes: &[u8]) -> laravel::Result<RuntimeInstance> {
    let ack = validate(json::document(bytes, MAX_ACK_BYTES)?)?;
    let now = laravel::now().timestamp();
    let last_error = ack.last_error.clone();
    let kill_switch = ack.kill_switch.clone();

    db::transaction(async |_| {
        // One credential's acks are serialized, so its instance cap holds under concurrency.
        let credential_id = credential.id;
        db::query!("SELECT id FROM credentials WHERE id = {credential_id} FOR UPDATE")
            .select()
            .await?;
        let existing = RuntimeInstance::query()
            .filter(
                RuntimeInstance::environment_id.eq(environment.id)
                    & RuntimeInstance::instance_id.eq(ack.instance_id.as_str()),
            )
            .first()
            .await?;
        match &existing {
            Some(instance) => require_owner(instance, credential).await?,
            None => make_room(environment, credential).await?,
        }
        let changed = existing.as_ref().is_none_or(|i| {
            i.state != ack.state
                || i.active_generation != ack.active_generation
                || i.active_snapshot != ack.active_snapshot
        });
        let previous = existing
            .as_ref()
            .map(|i| json!({ "state": i.state, "generation": i.active_generation }));

        let instance = match existing {
            Some(mut instance) => {
                update!(instance {
                    credential_id: Some(credential.id),
                    runtime_version: ack.runtime_version.as_str(),
                    state: ack.state,
                    active_generation: ack.active_generation,
                    active_snapshot: ack.active_snapshot.clone(),
                    previous_generation: ack.previous_generation,
                    last_error: last_error.clone(),
                    kill_switch: kill_switch.clone(),
                    observed_at: ack.observed_at,
                    last_seen_at: now,
                })
                .await?;
                instance
            }
            None => {
                create!(RuntimeInstance {
                    environment_id: environment.id,
                    credential_id: Some(credential.id),
                    instance_id: ack.instance_id.as_str(),
                    runtime_version: ack.runtime_version.as_str(),
                    state: ack.state,
                    active_generation: ack.active_generation,
                    active_snapshot: ack.active_snapshot.clone(),
                    previous_generation: ack.previous_generation,
                    last_error: last_error.clone(),
                    kill_switch: kill_switch.clone(),
                    observed_at: ack.observed_at,
                    last_seen_at: now,
                })
                .await?
            }
        };

        if let Some(snapshot) = acknowledged_snapshot(environment, &ack).await? {
            observe(environment, &snapshot).await?;
        }

        if changed {
            let application = contracts::application_of(environment).await?;
            audit::record(
                &Actor::credential(credential.id),
                &Trace::new(),
                audit::Change {
                    action: "runtime.acknowledged",
                    subject_type: "runtime_instance",
                    subject_id: instance.id.to_string(),
                    organization_id: Some(application.organization_id),
                    application_id: Some(application.id),
                    environment_id: Some(environment.id),
                    previous,
                    current: Some(json!({
                        "instanceId": instance.instance_id,
                        "state": instance.state,
                        "generation": instance.active_generation,
                        "error": ack.error_code,
                    })),
                    ..Default::default()
                },
            )
            .await?;
        }

        Ok(instance)
    })
    .await
}

/// An instance row belongs to the credential that created it: another credential may not
/// overwrite what it reports (P3X-7) while the owner is still usable. When the owner was revoked,
/// expired or deleted (a rotation), the instance moves to the credential acking now.
async fn require_owner(instance: &RuntimeInstance, credential: &Credential) -> laravel::Result<()> {
    let Some(owner) = instance.credential_id.filter(|owner| *owner != credential.id) else {
        return Ok(());
    };
    let owner_usable = Credential::find(owner).await?.is_some_and(|owner| owner.is_usable());
    if owner_usable {
        return Err(RegistryError::conflict(
            "This instance id is registered by another runtime credential.",
        ));
    }
    Ok(())
}

/// Keeps a credential under [`MAX_INSTANCES_PER_CREDENTIAL`] before it registers a new
/// instance: the stalest of its instances is removed if it has not been seen for
/// [`STALE_INSTANCE_SECONDS`], otherwise the new instance is refused (409).
async fn make_room(environment: &Environment, credential: &Credential) -> laravel::Result<()> {
    let mine = RuntimeInstance::query()
        .filter(RuntimeInstance::credential_id.eq(credential.id))
        .order_by(RuntimeInstance::last_seen_at.asc())
        .get()
        .await?;
    if mine.len() < MAX_INSTANCES_PER_CREDENTIAL {
        return Ok(());
    }
    let stale_before = laravel::now().timestamp().as_second() - STALE_INSTANCE_SECONDS;
    let Some(stalest) = mine
        .into_iter()
        .next()
        .filter(|i| i.last_seen_at.as_second() < stale_before)
    else {
        return Err(RegistryError::conflict(format!(
            "This runtime credential already has {MAX_INSTANCES_PER_CREDENTIAL} live instances."
        )));
    };

    let application = contracts::application_of(environment).await?;
    let (id, instance_id, last_seen_at) = (stalest.id, stalest.instance_id.clone(), stalest.last_seen_at);
    stalest.delete().await?;
    audit::record(
        &Actor::credential(credential.id),
        &Trace::new(),
        audit::Change {
            action: "runtime.pruned",
            subject_type: "runtime_instance",
            subject_id: id.to_string(),
            organization_id: Some(application.organization_id),
            application_id: Some(application.id),
            environment_id: Some(environment.id),
            previous: Some(json!({ "instanceId": instance_id, "lastSeenAt": last_seen_at })),
            reason: Some("the credential reached its instance limit".to_owned()),
            ..Default::default()
        },
    )
    .await?;
    Ok(())
}

/// Ids of the environment's newest generations that runtimes may still sync from.
async fn retained(environment: &Environment) -> laravel::Result<Vec<Uuid>> {
    let keep = laravel::config().section::<Registry>().retained_generations.max(1);
    let ids = DeploymentSnapshot::query()
        .filter(DeploymentSnapshot::environment_id.eq(environment.id))
        .order_by(DeploymentSnapshot::generation.desc())
        .limit(u64::try_from(keep)?)
        .pluck(DeploymentSnapshot::id)
        .await?;
    if ids.is_empty() {
        return Err(RegistryError::not_found());
    }
    Ok(ids)
}

async fn acknowledged_snapshot(environment: &Environment, ack: &Ack) -> laravel::Result<Option<DeploymentSnapshot>> {
    let (Some(generation), Some(snapshot_digest), RuntimeState::Active) =
        (ack.active_generation, ack.active_snapshot.as_deref(), ack.state)
    else {
        return Ok(None);
    };
    DeploymentSnapshot::query()
        .filter(
            DeploymentSnapshot::environment_id.eq(environment.id)
                & DeploymentSnapshot::generation.eq(generation)
                & DeploymentSnapshot::snapshot_digest.eq(snapshot_digest),
        )
        .first()
        .await
}

/// Marks what the runtime runs: every installation of the environment gets the artifact the
/// acknowledged generation gives it, or none if that generation leaves it out.
async fn observe(environment: &Environment, snapshot: &DeploymentSnapshot) -> laravel::Result<()> {
    let id = environment.id;
    let generation = snapshot.generation;
    let installed = snapshot.payload["installations"].clone();
    let now = laravel::now().timestamp();
    db::query!(
        "UPDATE installations i
         SET observed_generation = {generation},
             observed_artifact_digest = (
                 SELECT entry->>'artifact' FROM jsonb_array_elements({installed}::jsonb) entry
                 JOIN external_tenants t ON t.external_id = entry->>'tenant' AND t.environment_id = i.environment_id
                 JOIN features f ON f.slug = entry->>'feature'
                 WHERE t.id = i.tenant_id AND f.id = i.feature_id
                 LIMIT 1),
             observed_at = {now}
         WHERE i.environment_id = {id} AND (i.observed_generation IS NULL OR i.observed_generation <= {generation})"
    )
    .update()
    .await?;
    Ok(())
}

/// The management rules on top of the protocol's `runtime-ack` checks: a bounded instance id
/// and generations that fit the database.
fn validate(ack: RuntimeAck) -> laravel::Result<Ack> {
    let invalid = || RegistryError::invalid("Invalid ack.");
    if ack.instance_id.len() > MAX_INSTANCE_ID {
        return Err(invalid());
    }
    let generation = |value: Option<u64>| value.map(i64::try_from).transpose().map_err(|_| invalid());
    let observed_at = parse_utc_seconds(&ack.observed_at)
        .and_then(|seconds| Timestamp::from_second(seconds).ok())
        .ok_or_else(invalid)?;
    Ok(Ack {
        state: match ack.state {
            AckState::Active => RuntimeState::Active,
            AckState::Expired => RuntimeState::Expired,
            AckState::Unknown => RuntimeState::Unknown,
            AckState::Error => RuntimeState::Error,
        },
        active_generation: generation(ack.active_generation)?,
        previous_generation: generation(ack.previous_generation)?,
        error_code: ack.last_error.as_ref().map(|error| error.code.clone()),
        last_error: ack.last_error.as_ref().map(|error| json!(error)),
        kill_switch: ack.kill_switch.as_ref().map(|kill| json!(kill)),
        active_snapshot: ack.active_snapshot,
        instance_id: ack.instance_id,
        runtime_version: ack.runtime_version,
        observed_at,
    })
}

/// A stored envelope, decoded as a protocol `signed-envelope`.
async fn envelope(blob_digest: &str) -> laravel::Result<SignedEnvelope> {
    adaptive_protocol::decode(&blobs::get(blob_digest).await?)
        .map_err(|error| RegistryError::invalid(format!("Stored envelope {blob_digest}: {error}")))
}
