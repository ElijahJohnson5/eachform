//! Change facts for one tenant (ADR-0027): what publishing or restoring a built revision actually
//! changes against the revision the tenant has installed, derived by `eachform_protocol` from the
//! two artifacts, the environment's active contract and a registered capability catalog. Never
//! from a plan, a draft or a model's claims. Scoped first: an artifact the tenant was neither
//! offered nor ever had installed is not found. Nothing here decides a publication; the publish
//! policy (E1-b) evaluates the document and records its digest.

use std::collections::BTreeMap;

use eachform_protocol::{Authority, Document, Revision, change_facts_digest, derive_change_facts, validate_value};
use serde_json::Value;

use crate::actions::publication_binding::Subject;
use crate::actions::revision_contents::{self, RevisionContents};
use crate::actions::{catalogs, contracts, installation_history};
use crate::models::{Artifact, ContractSnapshot, Environment, ExternalTenant, Installation, StudioOffer};
use crate::support::digest;
use crate::support::errors::{OrNotFound, Refusal, RegistryError};

/// A canonical `change-facts` document and its digest (sha256 of its RFC 8785 canonical JSON).
#[derive(Debug, Clone)]
pub struct Derived {
    pub document: Value,
    pub digest: String,
}

/// The change facts of publishing (or restoring) the artifact `artifact_digest` for `tenant` in
/// `environment`, with the catalog `catalog_digest` registered for the environment.
///
/// The artifact must be in the tenant's scope: of an application of the environment, not built
/// for another tenant, and offered to this tenant in the environment or in its installation
/// history (a restore target). Otherwise it is not found, like another tenant's ids everywhere.
pub async fn derive(
    environment: &Environment,
    tenant: &ExternalTenant,
    artifact_digest: &str,
    catalog_digest: &str,
) -> laravel::Result<Derived> {
    digest::require_digest(artifact_digest)?;
    digest::require_digest(catalog_digest)?;
    if tenant.environment_id != environment.id {
        return Err(RegistryError::not_found());
    }
    let artifact = in_scope(environment, tenant, artifact_digest).await?;
    let installation = installation_of(environment, tenant, &artifact).await?;
    let contract = active_contract(environment).await?;
    derive_for(
        environment,
        installation.as_ref(),
        &artifact,
        None,
        &contract,
        catalog_digest,
    )
    .await
}

/// The change facts of a publication request's subject (an offer for one tenant), with the
/// catalog the offer pins. An offer without a pinned catalog has no facts (fail closed).
pub async fn for_subject(subject: &Subject) -> laravel::Result<Derived> {
    let catalog_digest = subject.offer.catalog_digest.as_deref().ok_or_else(|| {
        Refusal::plain(
            "catalog_unavailable",
            "The revision was offered without the capability catalog it was planned with.",
        )
    })?;
    let contract = active_contract(&subject.environment).await?;
    derive_for(
        &subject.environment,
        subject.installation.as_ref(),
        &subject.artifact,
        Some(&subject.contents),
        &contract,
        catalog_digest,
    )
    .await
}

async fn active_contract(environment: &Environment) -> laravel::Result<ContractSnapshot> {
    contracts::active(environment)
        .await?
        .ok_or_else(|| Refusal::plain("stale_contract", "The environment has no active contract."))
}

async fn installation_of(
    environment: &Environment,
    tenant: &ExternalTenant,
    artifact: &Artifact,
) -> laravel::Result<Option<Installation>> {
    Installation::query()
        .filter(
            Installation::environment_id.eq(environment.id)
                & Installation::tenant_id.eq(tenant.id)
                & Installation::feature_id.eq(artifact.feature_id),
        )
        .first()
        .await
}

/// An artifact offered to the tenant in the environment, or one its installation ever had.
async fn in_scope(
    environment: &Environment,
    tenant: &ExternalTenant,
    artifact_digest: &str,
) -> laravel::Result<Artifact> {
    let artifact = Artifact::query()
        .filter(
            Artifact::digest.eq(artifact_digest)
                & Artifact::application_id.eq(environment.application_id)
                & (Artifact::scope_tenant_id.is_null() | Artifact::scope_tenant_id.eq(tenant.id)),
        )
        .first()
        .await?
        .or_not_found()?;
    let offered = StudioOffer::query()
        .filter(
            StudioOffer::environment_id.eq(environment.id)
                & StudioOffer::artifact_id.eq(artifact.id)
                & (StudioOffer::tenant_id.is_null() | StudioOffer::tenant_id.eq(tenant.id)),
        )
        .first()
        .await?
        .is_some();
    if offered {
        return Ok(artifact);
    }
    let Some(installation) = installation_of(environment, tenant, &artifact).await? else {
        return Err(RegistryError::not_found());
    };
    let history = installation_history::revisions(installation.id).await?;
    if history.iter().any(|revision| revision.artifact_id == artifact.id) {
        Ok(artifact)
    } else {
        Err(RegistryError::not_found())
    }
}

async fn derive_for(
    environment: &Environment,
    installation: Option<&Installation>,
    candidate: &Artifact,
    loaded: Option<&RevisionContents>,
    contract: &ContractSnapshot,
    catalog_digest: &str,
) -> laravel::Result<Derived> {
    let catalog = catalogs::find(environment, catalog_digest).await?.ok_or_else(|| {
        Refusal::with(
            "catalog_unavailable",
            "The capability catalog this revision was planned with is not registered for the environment.",
            serde_json::json!({ "catalog": catalog_digest }),
        )
    })?;
    if catalog.contract_digest != contract.digest {
        return Err(Refusal::with(
            "stale_catalog",
            "The capability catalog was derived from another contract than the active one.",
            serde_json::json!({ "catalog": catalog.contract_digest, "active": contract.digest }),
        ));
    }
    let candidate_contents = match loaded {
        Some(contents) => contents.clone(),
        None => revision_contents::load(candidate).await?,
    };
    let installed = match installation {
        Some(installation) => {
            let artifact = Artifact::find(installation.artifact_id).await?.or_not_found()?;
            let contents = revision_contents::load(&artifact).await?;
            Some((artifact, contents))
        }
        None => None,
    };
    let installed_pages = installed.as_ref().map(|(_, contents)| pages(contents));
    let candidate_pages = pages(&candidate_contents);
    let installed_ui = installed.as_ref().map(|(_, contents)| ui(contents));
    let candidate_ui = ui(&candidate_contents);
    let installed_revision = installed
        .as_ref()
        .zip(installed_pages.as_ref())
        .zip(installed_ui.as_ref())
        .map(|(((artifact, contents), pages), ui)| Revision {
            manifest: &artifact.manifest,
            pages,
            ui,
            storage: contents.storage_document.as_ref(),
        });
    let facts = derive_change_facts(
        installed_revision,
        Revision {
            manifest: &candidate.manifest,
            pages: &candidate_pages,
            ui: &candidate_ui,
            storage: candidate_contents.storage_document.as_ref(),
        },
        Authority {
            contract: &contract.bundle,
            catalog: &catalog.catalog,
        },
    )
    .map_err(|error| RegistryError::conflict(error.to_string()))?;
    let document = serde_json::to_value(&facts)?;
    validate_value(Document::ChangeFacts, &document).map_err(|error| RegistryError::conflict(error.to_string()))?;
    let digest = change_facts_digest(&facts).map_err(|error| RegistryError::conflict(error.to_string()))?;
    Ok(Derived { document, digest })
}

/// Each slot's tree (a panel's, or a replaceable region's layout), by slot.
fn ui(contents: &RevisionContents) -> BTreeMap<String, Value> {
    contents.panels.iter().cloned().collect()
}

fn pages(contents: &RevisionContents) -> BTreeMap<String, Value> {
    contents
        .pages
        .iter()
        .map(|page| (page.id.clone(), page.tree.clone()))
        .collect()
}
