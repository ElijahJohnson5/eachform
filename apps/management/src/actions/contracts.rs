//! Host contract snapshots: registered immutably per environment, one active at a time.

use adaptive_protocol::{ContractBundle, Document};
use laravel::db;
use laravel::model::{create, update};
use serde_json::json;

use crate::actions::access::{Member, Trace};
use crate::actions::{audit, snapshots};
use crate::models::{Ability, ContractSnapshot, Environment, HostApplication};
use crate::support::errors::{OrNotFound, RegistryError};
use crate::support::{blobs, digest, json};

/// Registers a contract bundle for an environment. The same digest again returns the existing
/// snapshot (`created == false`); nothing is activated implicitly.
pub async fn register(
    member: &Member,
    trace: &Trace,
    app: &str,
    environment: &str,
    bytes: &[u8],
) -> laravel::Result<(ContractSnapshot, bool)> {
    member.authorize(Ability::RegisterContracts)?;
    let (application, environment) = member.environment(app, environment).await?;

    let value = json::protocol_document(Document::ContractBundle, bytes)?;
    let bundle: ContractBundle = json::from_value(value.clone())?;
    if bundle.app_id != application.slug || bundle.environment != environment.name {
        return Err(RegistryError::invalid(
            "The bundle's appId and environment must name this application and environment.",
        ));
    }

    let canonical = digest::canonical(&value)?;
    let contract_digest = digest::of_bytes(&canonical);
    if let Some(existing) = find(&environment, &contract_digest).await? {
        return Ok((existing, false));
    }

    blobs::put_expected(&contract_digest, &canonical).await?;

    let created = db::transaction(async |_| {
        let snapshot = create!(ContractSnapshot {
            environment_id: environment.id,
            digest: contract_digest.as_str(),
            protocol_version: i32::try_from(bundle.protocol_version)?,
            bundle: value.clone(),
            registered_by: Some(member.user_id),
        })
        .await?;

        audit::record(
            &member.actor(),
            trace,
            audit::Change {
                action: "contract.registered",
                subject_type: "contract_snapshot",
                subject_id: snapshot.id.to_string(),
                organization_id: Some(member.organization_id),
                application_id: Some(application.id),
                environment_id: Some(environment.id),
                current: Some(json!({ "digest": snapshot.digest })),
                ..Default::default()
            },
        )
        .await?;

        Ok(snapshot)
    })
    .await;

    match created {
        Ok(snapshot) => Ok((snapshot, true)),
        Err(error) if db::is_unique_violation(&error) => {
            Ok((find(&environment, &contract_digest).await?.or_not_found()?, false))
        }
        Err(error) => Err(error),
    }
}

/// Makes a registered snapshot the environment's active contract and republishes its snapshot.
pub async fn activate(
    member: &Member,
    trace: &Trace,
    app: &str,
    environment: &str,
    contract_digest: &str,
) -> laravel::Result<ContractSnapshot> {
    member.authorize(Ability::ActivateContracts)?;
    digest::require_digest(contract_digest)?;
    let (application, environment) = member.environment(app, environment).await?;
    let snapshot = find(&environment, contract_digest).await?.or_missing("contract")?;

    db::transaction(async |_| {
        let mut environment = lock_environment(&environment).await?;
        let previous = environment.active_contract_id;
        if previous == Some(snapshot.id) {
            return Ok(());
        }

        update!(environment {
            active_contract_id: Some(snapshot.id)
        })
        .await?;

        audit::record(
            &member.actor(),
            trace,
            audit::Change {
                action: "contract.activated",
                subject_type: "environment",
                subject_id: environment.id.to_string(),
                organization_id: Some(member.organization_id),
                application_id: Some(application.id),
                environment_id: Some(environment.id),
                previous: Some(json!({ "activeContract": previous.map(|id| id.to_string()) })),
                current: Some(json!({ "activeContract": snapshot.id.to_string(), "digest": snapshot.digest })),
                ..Default::default()
            },
        )
        .await?;

        snapshots::enqueue(&environment, "contract.activated").await
    })
    .await?;

    Ok(snapshot)
}

/// The environment's active contract, if any.
pub async fn active(environment: &Environment) -> laravel::Result<Option<ContractSnapshot>> {
    match environment.active_contract_id {
        Some(id) => ContractSnapshot::find(id).await,
        None => Ok(None),
    }
}

pub async fn find(environment: &Environment, contract_digest: &str) -> laravel::Result<Option<ContractSnapshot>> {
    ContractSnapshot::query()
        .filter(ContractSnapshot::environment_id.eq(environment.id) & ContractSnapshot::digest.eq(contract_digest))
        .first()
        .await
}

/// Re-reads an environment under `FOR UPDATE`, serializing changes to its desired state.
pub async fn lock_environment(environment: &Environment) -> laravel::Result<Environment> {
    let id = environment.id;
    db::query!("SELECT id FROM environments WHERE id = {id} FOR UPDATE")
        .select_one()
        .await?
        .or_not_found()?;
    Environment::find(id).await?.or_not_found()
}

/// The application an environment belongs to.
pub async fn application_of(environment: &Environment) -> laravel::Result<HostApplication> {
    HostApplication::find(environment.application_id).await?.or_not_found()
}

/// The contract snapshots registered for an environment, newest first.
pub async fn list(environment: &Environment) -> laravel::Result<Vec<ContractSnapshot>> {
    ContractSnapshot::query()
        .filter(ContractSnapshot::environment_id.eq(environment.id))
        .order_by(ContractSnapshot::created_at.desc())
        .limit(200)
        .get()
        .await
}
