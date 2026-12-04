//! Installations: the desired artifact, grants and state of a feature for one mapped tenant
//! (contracts §8). Every change audits and queues a new snapshot generation in one transaction.

use std::collections::BTreeMap;

use eachform_protocol::{ContractBundle, FeatureManifest};
use laravel::db;
use laravel::model::{create, update};
use serde::Deserialize;
use serde_json::{Value, json};

use crate::actions::access::{Member, Trace};
use crate::actions::{audit, contracts, drafts, snapshots};
use crate::models::{
    Ability, Artifact, DesiredState, Environment, ExternalTenant, Feature, HostApplication, Installation,
};
use crate::support::errors::{OrNotFound, RegistryError};
use crate::support::names::{CollectionOperations, Names};
use crate::support::{digest, json};

pub const MAX_BODY_BYTES: usize = 64 * 1024;
const MAX_NAMES: usize = 64;
const MAX_REASON: usize = 1000;

/// `PUT …/installations/{tenant}/{feature}`.
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct DesiredInstallation {
    pub artifact_digest: String,
    pub grants: Vec<String>,
    #[serde(default)]
    pub collections: Vec<String>,
    /// Record operations per collection (ADR-0017): `Some` sets exactly these (empty: none);
    /// `None` keeps the installation's current ones for the collections still granted (the
    /// management UI's install form, which does not show them yet).
    #[serde(default)]
    pub collection_operations: Option<BTreeMap<String, Vec<String>>>,
}

/// `POST …/disable` and `…/rollback`.
#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Reason {
    pub reason: String,
}

/// The scope an installation lives in, resolved from the member's organization.
struct Target {
    application: HostApplication,
    environment: Environment,
    tenant: ExternalTenant,
    feature: Feature,
}

/// Installs (or moves) a feature for a tenant at an approved artifact with the given grants.
pub async fn put(
    member: &Member,
    trace: &Trace,
    scope: (&str, &str, &str, &str),
    desired: DesiredInstallation,
) -> laravel::Result<Installation> {
    put_with_reason(member, trace, scope, desired, None).await
}

/// [`put`], with an optional reason (at most 1000 characters) for the audit log. The signed-in
/// UI asks for one; the API body (`installation-request`) has none.
pub async fn put_with_reason(
    member: &Member,
    trace: &Trace,
    (app, environment, tenant, feature): (&str, &str, &str, &str),
    desired: DesiredInstallation,
    reason: Option<&str>,
) -> laravel::Result<Installation> {
    member.authorize(Ability::Install)?;
    let target = target(member, app, environment, tenant, feature).await?;
    digest::require_digest(&desired.artifact_digest)?;

    let artifact = Artifact::query()
        .filter(
            Artifact::digest.eq(desired.artifact_digest.as_str())
                & Artifact::application_id.eq(target.application.id)
                & Artifact::feature_id.eq(target.feature.id),
        )
        .first()
        .await?
        .ok_or_else(|| RegistryError::invalid("No artifact of this feature has that digest."))?;
    if !artifact.is_approved() {
        return Err(RegistryError::conflict("The artifact is not approved."));
    }
    let grants = names(&desired.grants, "grants")?;
    let collections = names(&desired.collections, "collections")?;
    let requested_operations = desired
        .collection_operations
        .as_ref()
        .map(|requested| operations(requested, &collections))
        .transpose()?;
    let reason = optional_reason(reason)?;
    if !grants.is_subset_of(&artifact.requested_permissions()) {
        return Err(RegistryError::invalid(
            "Grants must be permissions the manifest requests.",
        ));
    }
    if !collections.is_subset_of(&artifact.collections) {
        return Err(RegistryError::invalid(
            "Collections must be collections the feature declares.",
        ));
    }

    db::transaction(async |_| {
        let environment = contracts::lock_environment(&target.environment).await?;
        require_compatible(&environment, &artifact).await?;
        let existing = find(&target).await?;
        let collection_operations = requested_operations.clone().unwrap_or_else(|| {
            existing
                .as_ref()
                .map(|current| current.collection_operations.within(&collections))
                .unwrap_or_default()
        });

        let installation = match existing {
            None => {
                create!(Installation {
                    environment_id: environment.id,
                    tenant_id: target.tenant.id,
                    feature_id: target.feature.id,
                    artifact_id: artifact.id,
                    previous_artifact_id: None::<laravel::str::Uuid>,
                    grants: grants.clone(),
                    collections: collections.clone(),
                    collection_operations: collection_operations.clone(),
                    desired_state: DesiredState::Enabled,
                })
                .await?
            }
            Some(mut installation) => {
                let unchanged = installation.artifact_id == artifact.id
                    && installation.grants == grants
                    && installation.collections == collections
                    && installation.collection_operations == collection_operations
                    && installation.desired_state == DesiredState::Enabled;
                if unchanged {
                    return Ok(installation);
                }
                let previous_artifact_id = if installation.artifact_id == artifact.id {
                    installation.previous_artifact_id
                } else {
                    Some(installation.artifact_id)
                };
                let before = summary(&installation).await?;
                update!(installation {
                    artifact_id: artifact.id,
                    previous_artifact_id,
                    grants: grants.clone(),
                    collections: collections.clone(),
                    collection_operations: collection_operations.clone(),
                    desired_state: DesiredState::Enabled,
                })
                .await?;
                record(
                    member,
                    trace,
                    &target,
                    &installation,
                    "installation.updated",
                    Some(before),
                    reason.clone(),
                )
                .await?;
                snapshots::enqueue(&environment, "installation.updated").await?;
                return Ok(installation);
            }
        };

        record(
            member,
            trace,
            &target,
            &installation,
            "installation.created",
            None,
            reason.clone(),
        )
        .await?;
        snapshots::enqueue(&environment, "installation.created").await?;
        Ok(installation)
    })
    .await
}

/// Disables an installation: its UI and guards leave the next snapshot generation.
pub async fn disable(
    member: &Member,
    trace: &Trace,
    (app, environment, tenant, feature): (&str, &str, &str, &str),
    reason: Reason,
) -> laravel::Result<Installation> {
    member.authorize(Ability::Install)?;
    let reason = require_reason(&reason)?;
    let target = target(member, app, environment, tenant, feature).await?;

    db::transaction(async |_| {
        let environment = contracts::lock_environment(&target.environment).await?;
        let mut installation = find(&target).await?.or_missing("installation")?;
        if installation.desired_state == DesiredState::Disabled {
            return Ok(installation);
        }
        let before = summary(&installation).await?;
        update!(installation {
            desired_state: DesiredState::Disabled
        })
        .await?;
        record(
            member,
            trace,
            &target,
            &installation,
            "installation.disabled",
            Some(before),
            Some(reason.clone()),
        )
        .await?;
        snapshots::enqueue(&environment, "installation.disabled").await?;
        Ok(installation)
    })
    .await
}

/// Rolls back to the previously installed artifact, published as a new, higher generation.
/// Rolls an installation back to its previous artifact. The desired state is kept (security
/// review P3X-12): an installation disabled during an incident stays disabled until someone
/// installs or enables it on purpose.
pub async fn rollback(
    member: &Member,
    trace: &Trace,
    (app, environment, tenant, feature): (&str, &str, &str, &str),
    reason: Reason,
) -> laravel::Result<Installation> {
    member.authorize(Ability::Install)?;
    let reason = require_reason(&reason)?;
    let target = target(member, app, environment, tenant, feature).await?;

    db::transaction(async |_| {
        let environment = contracts::lock_environment(&target.environment).await?;
        let mut installation = find(&target).await?.or_missing("installation")?;
        let previous_id = installation
            .previous_artifact_id
            .ok_or_else(|| RegistryError::conflict("There is no previous artifact to roll back to."))?;
        let previous = Artifact::find(previous_id).await?.or_not_found()?;
        if !previous.is_approved() {
            return Err(RegistryError::conflict("The previous artifact is not approved."));
        }
        require_compatible(&environment, &previous).await?;
        let collections = Names::new(
            installation
                .collections
                .as_slice()
                .iter()
                .filter(|c| previous.collections.contains(c))
                .cloned(),
        );
        let collection_operations = installation.collection_operations.within(&collections);
        let grants = Names::new(
            installation
                .grants
                .as_slice()
                .iter()
                .filter(|g| previous.requested_permissions().contains(g))
                .cloned(),
        );

        let before = summary(&installation).await?;
        update!(installation {
            artifact_id: previous.id,
            previous_artifact_id: Some(installation.artifact_id),
            grants,
            collections,
            collection_operations,
        })
        .await?;
        record(
            member,
            trace,
            &target,
            &installation,
            "installation.rolled_back",
            Some(before),
            Some(reason.clone()),
        )
        .await?;
        snapshots::enqueue(&environment, "installation.rolled_back").await?;
        Ok(installation)
    })
    .await
}

/// An installation as the API and UI show it: desired and observed state side by side.
pub async fn view(installation: &Installation) -> laravel::Result<Value> {
    let tenant = ExternalTenant::find(installation.tenant_id).await?.or_not_found()?;
    let feature = Feature::find(installation.feature_id).await?.or_not_found()?;
    let previous = match installation.previous_artifact_id {
        Some(id) => Artifact::find(id).await?.map(|artifact| artifact.digest),
        None => None,
    };
    let mut view = summary(installation).await?;
    view["id"] = json!(installation.id);
    view["tenant"] = json!(tenant.external_id);
    view["feature"] = json!(feature.slug);
    view["previousArtifact"] = json!(previous);
    view["observed"] = json!({
        "generation": installation.observed_generation,
        "artifact": installation.observed_artifact_digest,
        "at": installation.observed_at,
    });
    Ok(view)
}

/// The desired state of an installation, as audit events record it.
pub async fn summary(installation: &Installation) -> laravel::Result<Value> {
    let artifact = Artifact::find(installation.artifact_id).await?.or_not_found()?;
    Ok(json!({
        "artifact": artifact.digest,
        "version": artifact.version,
        "grants": installation.grants,
        "collections": installation.collections,
        "collectionOperations": installation.collection_operations,
        "state": installation.desired_state,
    }))
}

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

async fn target(member: &Member, app: &str, environment: &str, tenant: &str, feature: &str) -> laravel::Result<Target> {
    let (application, environment) = member.environment(app, environment).await?;
    let feature = drafts::find_feature(&application, feature)
        .await?
        .or_missing("feature")?;
    let tenant = ExternalTenant::query()
        .filter(ExternalTenant::environment_id.eq(environment.id) & ExternalTenant::external_id.eq(tenant))
        .first()
        .await?
        .ok_or_else(|| RegistryError::invalid("The tenant is not mapped in this environment."))?;

    Ok(Target {
        application,
        environment,
        tenant,
        feature,
    })
}

async fn find(target: &Target) -> laravel::Result<Option<Installation>> {
    Installation::query()
        .filter(
            Installation::environment_id.eq(target.environment.id)
                & Installation::tenant_id.eq(target.tenant.id)
                & Installation::feature_id.eq(target.feature.id),
        )
        .first()
        .await
}

async fn record(
    member: &Member,
    trace: &Trace,
    target: &Target,
    installation: &Installation,
    action: &str,
    previous: Option<Value>,
    reason: Option<String>,
) -> laravel::Result<()> {
    let mut current = summary(installation).await?;
    current["tenant"] = json!(target.tenant.external_id);
    current["feature"] = json!(target.feature.slug);
    audit::record(
        &member.actor(),
        trace,
        audit::Change {
            action,
            subject_type: "installation",
            subject_id: installation.id.to_string(),
            organization_id: Some(member.organization_id),
            application_id: Some(target.application.id),
            environment_id: Some(target.environment.id),
            previous,
            current: Some(current),
            reason,
        },
    )
    .await?;
    Ok(())
}

fn names(names: &[String], field: &str) -> laravel::Result<Names> {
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
fn operations(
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

fn optional_reason(reason: Option<&str>) -> laravel::Result<Option<String>> {
    match reason.map(str::trim) {
        None | Some("") => Ok(None),
        Some(reason) if reason.len() <= MAX_REASON => Ok(Some(reason.to_owned())),
        Some(_) => Err(RegistryError::invalid(format!(
            "A reason is at most {MAX_REASON} characters."
        ))),
    }
}

fn require_reason(reason: &Reason) -> laravel::Result<String> {
    let reason = reason.reason.trim().to_owned();
    if reason.is_empty() || reason.len() > MAX_REASON {
        return Err(RegistryError::invalid(format!(
            "A reason of 1 to {MAX_REASON} characters is required."
        )));
    }
    Ok(reason)
}

/// Every installation of an environment.
pub async fn for_environment(environment: &Environment) -> laravel::Result<Vec<Installation>> {
    Installation::query()
        .filter(Installation::environment_id.eq(environment.id))
        .get()
        .await
}
