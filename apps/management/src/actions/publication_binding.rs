//! The exact binding of a publication request (ADR-0020): one canonical document naming the
//! artifact, its manifest, source and build report, the contract it was built against and the
//! catalog it was planned with, the preview fixtures, the installation scope (environment, tenant,
//! the revision installed when it was asked for) and the proposed grants. The request stores it
//! with its digest; an approval must quote the digest, and is refused when the document derived
//! from the current state differs in anything.

use serde_json::{Value, json};

use crate::actions::revision_contents::{self, RevisionContents};
use crate::actions::{contracts, installation_history, installation_rules};
use crate::models::{
    Artifact, BuildRun, DesiredState, Environment, ExternalTenant, Feature, Installation, InstallationRevision,
    StudioOffer,
};
use crate::support::digest;
use crate::support::errors::{OrNotFound, Refusal};
use crate::support::names::CollectionOperations;

pub const BINDING_VERSION: u32 = 1;

/// Everything a binding is derived from, loaded for one tenant and offer.
#[derive(Debug)]
pub struct Subject {
    pub environment: Environment,
    pub tenant: ExternalTenant,
    pub feature: Feature,
    pub offer: StudioOffer,
    pub artifact: Artifact,
    pub run: BuildRun,
    pub contents: RevisionContents,
    pub installation: Option<Installation>,
    pub history: Vec<InstallationRevision>,
}

pub async fn subject(
    environment: &Environment,
    tenant: &ExternalTenant,
    offer: StudioOffer,
) -> laravel::Result<Subject> {
    let artifact = Artifact::find(offer.artifact_id).await?.or_not_found()?;
    let run = BuildRun::find(offer.build_run_id).await?.or_not_found()?;
    let feature = Feature::find(offer.feature_id).await?.or_not_found()?;
    let contents = revision_contents::load(&artifact).await?;
    let installation = Installation::query()
        .filter(
            Installation::environment_id.eq(environment.id)
                & Installation::tenant_id.eq(tenant.id)
                & Installation::feature_id.eq(feature.id),
        )
        .first()
        .await?;
    let history = match &installation {
        Some(installation) => installation_history::revisions(installation.id).await?,
        None => Vec::new(),
    };
    Ok(Subject {
        environment: environment.clone(),
        tenant: tenant.clone(),
        feature,
        offer,
        artifact,
        run,
        contents,
        installation,
        history,
    })
}

/// The proposed record operations: what the revision's pages use.
pub fn proposed_operations(subject: &Subject) -> laravel::Result<CollectionOperations> {
    subject.contents.required_operations()
}

/// The binding document and its digest, after the checks every request and approval repeats:
/// the offer is current, the environment still runs the contract the artifact was built
/// against, the artifact fits that contract, and its storage takes every layout this tenant's
/// records may have.
pub async fn derive(subject: &Subject) -> laravel::Result<(Value, String)> {
    if subject.offer.superseded_at.is_some() {
        return Err(Refusal::plain(
            "stale_build",
            "A newer build of this revision was offered. Review the new one.",
        ));
    }
    let active = contracts::active(&subject.environment)
        .await?
        .ok_or_else(|| Refusal::plain("stale_contract", "The environment has no active contract."))?;
    if active.digest != subject.artifact.contract_digest {
        return Err(Refusal::with(
            "stale_contract",
            "The revision was built against another application contract than the active one.",
            json!({ "built": subject.artifact.contract_digest, "active": active.digest }),
        ));
    }
    installation_rules::require_compatible(&subject.environment, &subject.artifact).await?;
    let issues = installation_history::storage_issues(&subject.artifact, &subject.history).await?;
    if !issues.is_empty() {
        return Err(Refusal::with(
            "incompatible_storage",
            "Records saved by an earlier revision could not be kept safely by this one.",
            json!(issues),
        ));
    }

    let operations = proposed_operations(subject)?;
    let base = match &subject.installation {
        Some(installation) => {
            let artifact = Artifact::find(installation.artifact_id).await?.or_not_found()?;
            json!({
                "artifact": artifact.digest,
                "state": match installation.desired_state {
                    DesiredState::Enabled => "enabled",
                    DesiredState::Disabled => "disabled",
                },
            })
        }
        None => Value::Null,
    };
    let binding = json!({
        "binding": BINDING_VERSION,
        "kind": "publish",
        "environment": subject.environment.id,
        "tenant": subject.tenant.external_id,
        "feature": subject.feature.slug,
        "version": subject.artifact.version,
        "offer": subject.offer.id,
        "build": subject.run.id,
        "artifact": subject.artifact.digest,
        "manifest": subject.artifact.descriptor["manifest"]["digest"],
        "source": subject.artifact.source_digest,
        "report": subject.run.report_digest,
        "contract": subject.artifact.contract_digest,
        "catalog": subject.offer.catalog_digest,
        "fixtures": subject.offer.fixtures_digest,
        "grants": {
            "permissions": subject.artifact.requested_permissions(),
            "collections": subject.contents.collections(),
            "collectionOperations": operations,
        },
        "base": base,
    });
    let binding_digest = digest::of_json(&binding)?;
    Ok((binding, binding_digest))
}

/// The top-level members of two bindings that differ (what made an approval stale).
pub fn differences(bound: &Value, current: &Value) -> Vec<String> {
    let empty = serde_json::Map::new();
    let bound = bound.as_object().unwrap_or(&empty);
    let current = current.as_object().unwrap_or(&empty);
    let mut keys: Vec<&String> = bound.keys().chain(current.keys()).collect();
    keys.sort();
    keys.dedup();
    keys.into_iter()
        .filter(|key| bound.get(*key) != current.get(*key))
        .cloned()
        .collect()
}
