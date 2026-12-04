//! Studio rollback (ADR-0020): a tenant admin restores a revision this tenant had installed
//! before, through a new managed deployment (a new snapshot generation), with the feature's
//! identity and records kept. It needs no new provider approval: the revision and its grants were
//! approved for this tenant already, and only those still allowed are restored. It is refused when
//! the installed revision moved on since the tenant looked, or when the revision could not keep
//! the records saved since (the protocol's storage compatibility check, no migration engine).

use laravel::db;
use laravel::model::{create, update};
use serde::Deserialize;
use serde_json::json;

use crate::actions::access::Trace;
use crate::actions::installation_history::{self, StorageIssue};
use crate::actions::publication_requests::{lock_scope, tenant_actor};
use crate::actions::studio::Principal;
use crate::actions::{audit, contracts, installation_rules, snapshots};
use crate::models::{Artifact, Feature, Installation, PublicationKind, PublicationRequest, PublicationState};
use crate::support::digest;
use crate::support::errors::{OrNotFound, Refusal};
use crate::support::names::Names;

pub const MAX_BODY_BYTES: usize = 1024;

/// `POST /api/v1/studio/features/{feature}/rollback`.
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RollbackAsk {
    /// The historical revision to restore.
    pub target_artifact_digest: String,
    /// The revision the tenant saw as current.
    pub expected_artifact_digest: String,
}

pub async fn rollback(
    principal: &Principal,
    trace: &Trace,
    feature_slug: &str,
    ask: RollbackAsk,
) -> laravel::Result<PublicationRequest> {
    digest::require_digest(&ask.target_artifact_digest)?;
    digest::require_digest(&ask.expected_artifact_digest)?;
    Box::pin(db::transaction(async |_| {
        let (environment, tenant) = lock_scope(principal).await?;
        let feature = Feature::query()
            .filter(
                Feature::application_id.eq(principal.application_id)
                    & Feature::slug.eq(feature_slug)
                    & Feature::owner_tenant_id.is_null(),
            )
            .first()
            .await?
            .or_not_found()?;
        let environment = contracts::lock_environment(&environment).await?;
        let mut installation = Installation::query()
            .filter(
                Installation::environment_id.eq(environment.id)
                    & Installation::tenant_id.eq(tenant.id)
                    & Installation::feature_id.eq(feature.id),
            )
            .first()
            .await?
            .or_not_found()?;
        let history = installation_history::revisions(installation.id).await?;
        let target = Artifact::query()
            .filter(
                Artifact::digest.eq(ask.target_artifact_digest.as_str())
                    & Artifact::feature_id.eq(feature.id),
            )
            .first()
            .await?
            .filter(|target| history.iter().any(|revision| revision.artifact_id == target.id))
            .or_not_found()?;
        let current = Artifact::find(installation.artifact_id).await?.or_not_found()?;
        if current.digest != ask.expected_artifact_digest {
            return Err(Refusal::with(
                "stale_revision",
                "The installed revision changed since you looked. Reload and choose again.",
                json!({ "current": current.digest }),
            ));
        }
        if target.id == current.id {
            return Err(Refusal::plain("already_active", "This revision is already the current one."));
        }
        if !target.is_approved() {
            return Err(Refusal::plain("rollback_incompatible", "This revision is no longer approved."));
        }
        installation_rules::require_compatible(&environment, &target)
            .await
            .map_err(|_| {
                Refusal::plain(
                    "rollback_incompatible",
                    format!(
                        "Revision {} cannot be restored: it needs parts of FieldOps the current application contract no longer provides.",
                        target.version
                    ),
                )
            })?;
        let issues = installation_history::storage_issues(&target, &history).await?;
        if !issues.is_empty() {
            return Err(Refusal::with(
                "rollback_incompatible",
                incompatible_message(&target.version, &issues),
                json!({ "issues": issues }),
            ));
        }

        // The grants that revision had, as far as it still requests them.
        let restored = history
            .iter()
            .rev()
            .find(|revision| revision.artifact_id == target.id)
            .or_not_found()?;
        let requested = target.requested_permissions();
        let grants = Names::new(restored.grants.as_slice().iter().filter(|g| requested.contains(g)).cloned());
        let collections = Names::new(
            restored
                .collections
                .as_slice()
                .iter()
                .filter(|c| target.collections.contains(c))
                .cloned(),
        );
        let collection_operations = restored.collection_operations.within(&collections);

        let now = laravel::now().timestamp();
        db::query!(
            "UPDATE publication_requests
                SET state = 'stale', decided_at = {now}, updated_at = {now},
                    decision_reason = 'A rollback changed the installed revision.'
              WHERE environment_id = {environment.id} AND tenant_id = {tenant.id}
                AND feature_id = {feature.id} AND state = 'awaiting_approval'"
        )
        .update()
        .await?;
        let binding = json!({
            "binding": 1,
            "kind": "rollback",
            "environment": environment.id,
            "tenant": tenant.external_id,
            "feature": feature.slug,
            "version": target.version,
            "artifact": target.digest,
            "manifest": target.descriptor["manifest"]["digest"],
            "contract": target.contract_digest,
            "grants": {
                "permissions": grants,
                "collections": collections,
                "collectionOperations": collection_operations,
            },
            "base": { "artifact": current.digest },
        });
        let binding_digest = digest::of_json(&binding)?;
        let request = create!(PublicationRequest {
            id: laravel::str::uuid7(),
            environment_id: environment.id,
            tenant_id: tenant.id,
            feature_id: feature.id,
            kind: PublicationKind::Rollback,
            offer_id: None::<laravel::str::Uuid>,
            artifact_id: target.id,
            base_artifact_id: Some(current.id),
            binding: binding.clone(),
            binding_digest: binding_digest.as_str(),
            state: PublicationState::Approved,
            tenant_actor_id: principal.actor_id.as_str(),
            decided_at: Some(now),
            decision_reason: Some("Restores a revision already approved for your organization.".to_owned()),
        })
        .await?;

        update!(installation {
            artifact_id: target.id,
            previous_artifact_id: Some(current.id),
            grants: grants.clone(),
            collections: collections.clone(),
            collection_operations: collection_operations.clone(),
        })
        .await?;
        installation_history::append(&installation, "studio.rolled_back", Some(request.id)).await?;
        audit::record(
            &tenant_actor(principal),
            trace,
            audit::Change {
                action: "installation.rolled_back",
                subject_type: "installation",
                subject_id: installation.id.to_string(),
                organization_id: Some(principal.organization_id),
                application_id: Some(principal.application_id),
                environment_id: Some(environment.id),
                previous: Some(json!({ "artifact": current.digest, "version": current.version })),
                current: Some(json!({
                    "artifact": target.digest,
                    "version": target.version,
                    "publicationRequest": request.id,
                    "bindingDigest": binding_digest,
                })),
                reason: Some("Studio rollback".to_owned()),
            },
        )
        .await?;
        snapshots::enqueue(&environment, "studio.rollback").await?;
        Ok(request)
    }))
    .await
}

/// Why a revision cannot take the records saved since, in words a tenant admin can act on.
fn incompatible_message(version: &str, issues: &[StorageIssue]) -> String {
    let reasons: Vec<String> = issues
        .iter()
        .map(|issue| {
            let collection = issue.at.split('.').next().unwrap_or(&issue.at);
            match issue.code.as_str() {
                "version_decreased" => format!(
                    "'{collection}' records may have been saved by revision {} in a newer layout that revision {version} cannot keep",
                    issue.against_version
                ),
                "collection_removed" => format!("revision {version} has no '{collection}' records, which revision {} keeps", issue.against_version),
                "property_removed" => format!("revision {version} would drop the field '{}' that revision {} saves", issue.at, issue.against_version),
                code => format!("'{}' differs from revision {} ({code})", issue.at, issue.against_version),
            }
        })
        .collect();
    format!(
        "Revision {version} cannot be restored: {}. Your records are unchanged and the current revision keeps running.",
        reasons.join("; ")
    )
}
