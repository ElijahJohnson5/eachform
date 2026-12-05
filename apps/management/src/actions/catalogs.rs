//! Host capability catalogs (ADR-0027), registered immutably per environment by digest. Studio
//! conversations, candidates and offers pin a catalog by digest; change facts read its content
//! (the roles each page surface admits). A catalog must name this application and environment
//! and be derived from one of the environment's registered contracts.
//!
//! `POST …/environments/{env}/catalogs` registers one (`eachform contracts push --catalog`),
//! authorized like a contract registration.

use eachform_protocol::{CapabilityCatalog, Document};
use laravel::db;
use laravel::model::create;
use serde_json::json;

use crate::actions::access::{Member, Trace};
use crate::actions::{audit, contracts};
use crate::models::{Ability, CatalogSnapshot, Environment};
use crate::support::errors::{OrNotFound, RegistryError};
use crate::support::{digest, json};

/// Registers a capability catalog for an environment. The same digest again returns the existing
/// snapshot (`created == false`).
pub async fn register(
    member: &Member,
    trace: &Trace,
    app: &str,
    environment: &str,
    bytes: &[u8],
) -> laravel::Result<(CatalogSnapshot, bool)> {
    member.authorize(Ability::RegisterContracts)?;
    let (application, environment) = member.environment(app, environment).await?;

    let value = json::protocol_document(Document::CapabilityCatalog, bytes)?;
    let catalog: CapabilityCatalog = json::from_value(value.clone())?;
    if catalog.app_id != application.slug || catalog.environment != environment.name {
        return Err(RegistryError::invalid(
            "The catalog's appId and environment must name this application and environment.",
        ));
    }
    if contracts::find(&environment, &catalog.contract).await?.is_none() {
        return Err(RegistryError::conflict(
            "The catalog was derived from a contract this environment has not registered.",
        ));
    }
    let catalog_digest = digest::of_json(&value)?;
    if let Some(existing) = find(&environment, &catalog_digest).await? {
        return Ok((existing, false));
    }

    let created = db::transaction(async |_| {
        let snapshot = create!(CatalogSnapshot {
            environment_id: environment.id,
            digest: catalog_digest.as_str(),
            contract_digest: catalog.contract.as_str(),
            catalog: value.clone(),
            registered_by: Some(member.user_id),
        })
        .await?;
        audit::record(
            &member.actor(),
            trace,
            audit::Change {
                action: "catalog.registered",
                subject_type: "catalog_snapshot",
                subject_id: snapshot.id.to_string(),
                organization_id: Some(member.organization_id),
                application_id: Some(application.id),
                environment_id: Some(environment.id),
                current: Some(json!({ "digest": snapshot.digest, "contract": snapshot.contract_digest })),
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
            Ok((find(&environment, &catalog_digest).await?.or_not_found()?, false))
        }
        Err(error) => Err(error),
    }
}

/// The environment's newest catalog derived from `contract_digest`, if any.
pub async fn latest_for_contract(
    environment: &Environment,
    contract_digest: &str,
) -> laravel::Result<Option<CatalogSnapshot>> {
    CatalogSnapshot::query()
        .filter(
            CatalogSnapshot::environment_id.eq(environment.id) & CatalogSnapshot::contract_digest.eq(contract_digest),
        )
        .order_by(CatalogSnapshot::created_at.desc())
        .order_by(CatalogSnapshot::id.desc())
        .first()
        .await
}

/// The environment's catalog with this digest, if registered.
pub async fn find(environment: &Environment, catalog_digest: &str) -> laravel::Result<Option<CatalogSnapshot>> {
    CatalogSnapshot::query()
        .filter(CatalogSnapshot::environment_id.eq(environment.id) & CatalogSnapshot::digest.eq(catalog_digest))
        .first()
        .await
}
