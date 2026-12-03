//! What runtimes pull and report (contracts §6). A runtime credential reaches only its own
//! environment, and only objects that environment's retained snapshots reference.

use laravel::db;
use laravel::model::{create, update};
use laravel::str::Uuid;
use laravel::time::Timestamp;
use serde::Deserialize;
use serde_json::{Value, json};

use crate::actions::access::{Actor, Trace};
use crate::actions::{audit, contracts, snapshots};
use crate::config::registry::Registry;
use crate::models::{
    Artifact, Credential, CredentialKind, DeploymentSnapshot, Environment, RuntimeInstance, RuntimeState,
};
use crate::support::errors::{OrNotFound, RegistryError};
use crate::support::{blobs, digest, json};

pub const MAX_ACK_BYTES: usize = 16 * 1024;

/// The newest signed generation: snapshot and index envelopes, and the ETag (the snapshot
/// envelope's digest).
#[derive(Debug)]
pub struct Latest {
    pub etag: String,
    pub snapshot: Value,
    pub index: Value,
}

/// `POST /runtime/ack` (contracts §6).
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Ack {
    pub protocol: u32,
    pub instance_id: String,
    pub runtime_version: String,
    pub state: RuntimeState,
    #[serde(default)]
    pub active_generation: Option<i64>,
    #[serde(default)]
    pub active_snapshot: Option<String>,
    #[serde(default)]
    pub previous_generation: Option<i64>,
    #[serde(default)]
    pub last_error: Option<AckError>,
    #[serde(default)]
    pub kill_switch: Option<KillSwitch>,
    pub observed_at: Timestamp,
}

#[derive(Debug, Deserialize, serde::Serialize)]
#[serde(deny_unknown_fields)]
pub struct AckError {
    pub code: String,
    pub message: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub generation: Option<i64>,
}

#[derive(Debug, Deserialize, serde::Serialize)]
#[serde(deny_unknown_fields)]
pub struct KillSwitch {
    pub digest: String,
    pub entries: i64,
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
        snapshot: blobs::get_json(&snapshot.snapshot_envelope_digest).await?,
        index: blobs::get_json(&snapshot.index_envelope_digest).await?,
    }))
}

/// A signed artifact envelope, only if a retained generation of this environment installs it.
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
    blobs::get_json(&artifact.envelope_digest.or_not_found()?).await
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
    let ack: Ack = json::decode(bytes, MAX_ACK_BYTES)?;
    validate(&ack)?;
    let now = laravel::now().timestamp();
    let last_error = ack.last_error.as_ref().map(|e| json!(e));
    let kill_switch = ack.kill_switch.as_ref().map(|k| json!(k));

    db::transaction(async |_| {
        let existing = RuntimeInstance::query()
            .filter(
                RuntimeInstance::environment_id.eq(environment.id)
                    & RuntimeInstance::instance_id.eq(ack.instance_id.as_str()),
            )
            .first()
            .await?;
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
                        "error": ack.last_error.as_ref().map(|e| &e.code),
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

fn validate(ack: &Ack) -> laravel::Result<()> {
    let id_ok = !ack.instance_id.is_empty()
        && ack.instance_id.len() <= 128
        && ack
            .instance_id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b':' | b'-'));
    let version_ok = !ack.runtime_version.is_empty() && ack.runtime_version.len() <= 64;
    let snapshot_ok = ack.active_snapshot.as_deref().is_none_or(digest::is_digest);
    let error_ok = ack
        .last_error
        .as_ref()
        .is_none_or(|e| e.code.len() <= 64 && e.message.len() <= 1024);
    let kill_ok = ack
        .kill_switch
        .as_ref()
        .is_none_or(|k| digest::is_digest(&k.digest) && k.entries >= 0);
    if ack.protocol == 1 && id_ok && version_ok && snapshot_ok && error_ok && kill_ok {
        Ok(())
    } else {
        Err(RegistryError::invalid("Invalid ack."))
    }
}
