//! What installing an artifact would leave unseen, before and after: the UI it contributes that
//! the runtime would always withhold for a permission or for feature records it may not use
//! (`unreachable_ui`). Warnings only; nothing here refuses an installation or changes one.
//!
//! `POST …/environments/{env}/installation-checks` asks for one artifact and the grants an
//! install would give it (`eachform ship` before it asks for confirmation). `GET
//! …/installations` carries the same warnings for every installation of the environment
//! (`eachform doctor`), and the Console's feature page for each tenant.

use std::collections::BTreeMap;

use serde::Deserialize;
use serde_json::{Value, json};

use crate::actions::access::Member;
use crate::actions::drafts;
use crate::actions::installation_rules::{names, operations};
use crate::actions::unreachable_ui::{Context, RecordGrants, UnreachableUi};
use crate::models::{Ability, Artifact, Feature, Installation};
use crate::support::digest;
use crate::support::errors::{OrNotFound, RegistryError};

pub const MAX_BODY_BYTES: usize = 16 * 1024;

/// The body of `POST …/installation-checks`.
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct InstallationCheck {
    pub feature: String,
    pub artifact_digest: String,
    #[serde(default)]
    pub grants: Vec<String>,
    /// The collections the install would grant, as in an `installation-request` (absent: none).
    #[serde(default)]
    pub collections: Vec<String>,
    /// Their record operations, as in an `installation-request` (absent: none).
    #[serde(default)]
    pub collection_operations: BTreeMap<String, Vec<String>>,
}

/// The warnings for installing `check.artifact_digest` of a provider feature with `check.grants`,
/// `check.collections` and `check.collection_operations` in the member's environment. Any member may ask; the artifact must be the feature's and built
/// for no single tenant, like an installation's.
pub async fn check(member: &Member, app: &str, environment: &str, check: &InstallationCheck) -> laravel::Result<Value> {
    member.authorize(Ability::View)?;
    let (application, environment) = member.environment(app, environment).await?;
    let feature = drafts::find_feature(&application, &check.feature)
        .await?
        .or_missing("feature")?;
    digest::require_digest(&check.artifact_digest)?;
    let grants = names(&check.grants, "grants")?;
    let collections = names(&check.collections, "collections")?;
    let collection_operations = operations(&check.collection_operations, &collections)?;
    let artifact = Artifact::query()
        .filter(
            Artifact::digest.eq(check.artifact_digest.as_str())
                & Artifact::application_id.eq(application.id)
                & Artifact::feature_id.eq(feature.id),
        )
        .first()
        .await?
        .filter(|artifact| artifact.scope_tenant_id.is_none())
        .ok_or_else(|| RegistryError::invalid("No artifact of this feature has that digest."))?;
    let warnings = match Context::of(&environment).await? {
        Some(context) => {
            let records = RecordGrants {
                collections: &collections,
                operations: &collection_operations,
            };
            context.findings(&feature.slug, &artifact, &grants, records).await?
        }
        None => Vec::new(),
    };
    Ok(json!({
        "feature": feature.slug,
        "artifactDigest": artifact.digest,
        "grants": grants,
        "collections": collections,
        "collectionOperations": collection_operations,
        "warnings": warnings,
    }))
}

/// The warnings of an existing installation: its artifact with its grants.
pub async fn of_installation(context: &Context, installation: &Installation) -> laravel::Result<Vec<UnreachableUi>> {
    let artifact = Artifact::find(installation.artifact_id).await?.or_not_found()?;
    let feature = Feature::find(installation.feature_id).await?.or_not_found()?;
    let records = RecordGrants {
        collections: &installation.collections,
        operations: &installation.collection_operations,
    };
    context
        .findings(&feature.slug, &artifact, &installation.grants, records)
        .await
}
