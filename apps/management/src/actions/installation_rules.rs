//! The rules every installation change applies: grant and collection names, record operations,
//! reasons, and compatibility of an artifact with the environment's active contract.

use std::collections::BTreeMap;

use eachform_protocol::{ContractBundle, FeatureManifest};

use crate::actions::contracts;
use crate::actions::installations::Reason;
use crate::models::{Artifact, Environment, Installation};
use crate::support::errors::{OrNotFound, PreconditionFailed, RegistryError};
use crate::support::json;
use crate::support::names::{CollectionOperations, Names};

pub const MAX_NAMES: usize = 64;
const MAX_REASON: usize = 1000;

/// Checks the artifact's `requires` against the environment's active contract (spec §10).
pub async fn require_compatible(environment: &Environment, artifact: &Artifact) -> laravel::Result<()> {
    let contract = contracts::active(environment)
        .await?
        .ok_or_else(|| RegistryError::conflict("The environment has no active contract."))?;
    let bundle: ContractBundle = json::from_value(contract.bundle)?;
    let manifest: FeatureManifest = json::from_value(artifact.manifest.clone())?;

    let requires = &manifest.requires;
    let versions = |declared: BTreeMap<&String, &String>, required: &BTreeMap<String, String>| {
        required.iter().all(|(name, range)| {
            declared
                .get(name)
                .is_some_and(|version| eachform_protocol::semver::satisfies(range, version))
        })
    };
    let compatible = versions(
        bundle.slots.iter().map(|(k, v)| (k, &v.version)).collect(),
        &requires.slots,
    ) && versions(
        bundle.resources.iter().map(|(k, v)| (k, &v.version)).collect(),
        &requires.resources,
    ) && versions(
        bundle.actions.iter().map(|(k, v)| (k, &v.version)).collect(),
        &requires.actions,
    ) && versions(
        bundle.hooks.iter().map(|(k, v)| (k, &v.version)).collect(),
        &requires.hooks,
    ) && versions(
        bundle.components.iter().map(|(k, v)| (k, &v.version)).collect(),
        &requires.components,
    ) && versions(
        bundle.page_surfaces.iter().map(|(k, v)| (k, &v.version)).collect(),
        &requires.page_surfaces,
    );
    if compatible {
        Ok(())
    } else {
        Err(RegistryError::conflict(
            "The artifact requires primitives the active contract does not provide.",
        ))
    }
}

pub fn names(names: &[String], field: &str) -> laravel::Result<Names> {
    let valid = names.len() <= MAX_NAMES
        && names.iter().all(|name| {
            name.len() <= 128
                && name.starts_with(|c: char| c.is_ascii_lowercase())
                && name
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'-'))
        });
    if valid {
        Ok(Names::new(names.iter().cloned()))
    } else {
        Err(RegistryError::invalid(format!("Invalid {field}.")))
    }
}

/// The record operations granted per collection: only granted collections, only the protocol's
/// operations, sorted and de-duplicated; a collection with an empty list is left out (no
/// operations either way).
pub fn operations(
    operations: &BTreeMap<String, Vec<String>>,
    collections: &Names,
) -> laravel::Result<CollectionOperations> {
    let mut granted = BTreeMap::new();
    for (collection, ops) in operations {
        if !collections.contains(collection) {
            return Err(RegistryError::invalid(
                "Collection operations must name granted collections.",
            ));
        }
        if ops.len() > RECORD_OPERATIONS.len() || !ops.iter().all(|op| RECORD_OPERATIONS.contains(&op.as_str())) {
            return Err(RegistryError::invalid(
                "Collection operations are read, list, create, update and transition.",
            ));
        }
        if !ops.is_empty() {
            granted.insert(collection.clone(), Names::new(ops.iter().cloned()));
        }
    }
    Ok(CollectionOperations(granted))
}

/// The protocol's `recordOperation` names.
const RECORD_OPERATIONS: [&str; 5] = ["read", "list", "create", "update", "transition"];

pub fn optional_reason(reason: Option<&str>) -> laravel::Result<Option<String>> {
    match reason.map(str::trim) {
        None | Some("") => Ok(None),
        Some(reason) if reason.len() <= MAX_REASON => Ok(Some(reason.to_owned())),
        Some(_) => Err(RegistryError::invalid(format!(
            "A reason is at most {MAX_REASON} characters."
        ))),
    }
}

pub fn require_reason(reason: &Reason) -> laravel::Result<String> {
    let reason = reason.reason.trim().to_owned();
    if reason.is_empty() || reason.len() > MAX_REASON {
        return Err(RegistryError::invalid(format!(
            "A reason of 1 to {MAX_REASON} characters is required."
        )));
    }
    Ok(reason)
}

/// Refuses a change bound to the artifact a person saw (`expected`) when the installation has
/// moved to another artifact since: they must look again before acting (E7-d).
pub async fn require_unmoved(installation: &Installation, expected: Option<&str>) -> laravel::Result<()> {
    let Some(expected) = expected else {
        return Ok(());
    };
    let current = Artifact::find(installation.artifact_id).await?.or_not_found()?;
    if current.digest == expected {
        return Ok(());
    }
    Err(PreconditionFailed {
        code: "installation_moved",
        message: format!(
            "The installation moved to {} since {expected} was shown; review it again.",
            current.digest
        ),
        details: serde_json::json!({ "expected": expected, "current": current.digest }),
    }
    .into())
}
