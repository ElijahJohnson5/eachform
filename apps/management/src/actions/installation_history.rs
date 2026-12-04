//! The append-only history of an installation's desired state (ADR-0020): every change writes a
//! row in the same transaction as the change. Rollback targets come from here, and a revision
//! may only become current when its storage can take every layout records may have been saved
//! with (the protocol's storage compatibility check against each artifact the tenant ever had).

use std::collections::BTreeSet;

use eachform_protocol::{FeatureStorage, check_storage_compatibility};
use laravel::model::create;
use laravel::str::Uuid;
use serde::Serialize;

use crate::actions::releases;
use crate::models::{Artifact, Installation, InstallationRevision};
use crate::support::errors::OrNotFound;
use crate::support::json;

/// Records the installation's current desired state as its newest revision.
pub async fn append(installation: &Installation, cause: &str, request: Option<Uuid>) -> laravel::Result<()> {
    create!(InstallationRevision {
        installation_id: installation.id,
        artifact_id: installation.artifact_id,
        grants: installation.grants.clone(),
        collections: installation.collections.clone(),
        collection_operations: installation.collection_operations.clone(),
        desired_state: installation.desired_state,
        cause,
        publication_request_id: request,
    })
    .await?;
    Ok(())
}

/// Every revision of an installation, oldest first.
pub async fn revisions(installation_id: Uuid) -> laravel::Result<Vec<InstallationRevision>> {
    InstallationRevision::query()
        .filter(InstallationRevision::installation_id.eq(installation_id))
        .order_by(InstallationRevision::id.asc())
        .get()
        .await
}

/// One storage incompatibility, as Studio and the API report it.
#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct StorageIssue {
    /// The protocol issue code (`version_decreased`, `property_removed`, ...).
    pub code: String,
    /// `<collection>` or `<collection>.<field>`.
    pub at: String,
    /// The version of the revision whose layout the candidate cannot take.
    pub against_version: String,
}

/// The storage a built artifact declares (`None` for a feature without storage).
pub async fn storage_of(artifact: &Artifact) -> laravel::Result<Option<FeatureStorage>> {
    let Some(path) = artifact.manifest["storage"]["path"].as_str() else {
        return Ok(None);
    };
    match releases::json_file(artifact, path).await? {
        Some(value) => Ok(Some(json::from_value(value)?)),
        None => Ok(None),
    }
}

/// Whether `candidate` may become current for an installation with this history: its storage
/// must be a compatible next storage for the storage of every artifact in the history (records
/// may have been written under any of them). Empty means compatible.
pub async fn storage_issues(
    candidate: &Artifact,
    history: &[InstallationRevision],
) -> laravel::Result<Vec<StorageIssue>> {
    let next = storage_of(candidate).await?.unwrap_or_else(empty_storage);
    let mut seen = BTreeSet::new();
    let mut issues = Vec::new();
    for revision in history {
        if revision.artifact_id == candidate.id || !seen.insert(revision.artifact_id) {
            continue;
        }
        let previous = Artifact::find(revision.artifact_id).await?.or_not_found()?;
        let Some(storage) = storage_of(&previous).await? else {
            continue;
        };
        for issue in check_storage_compatibility(&storage, &next) {
            let issue = StorageIssue {
                code: issue.code.as_str().to_owned(),
                at: issue.at,
                against_version: previous.version.clone(),
            };
            if !issues.contains(&issue) {
                issues.push(issue);
            }
        }
    }
    Ok(issues)
}

fn empty_storage() -> FeatureStorage {
    FeatureStorage {
        protocol: 1,
        collections: std::collections::BTreeMap::new(),
    }
}
