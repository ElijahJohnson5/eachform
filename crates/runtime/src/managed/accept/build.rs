//! Building one verified generation from the store alone: artifacts, staging bundles, the
//! contract, the installation index and the assembled installations.

use std::collections::{BTreeMap, BTreeSet};
use std::path::Path;
use std::sync::Arc;

use eachform_protocol::signature::TrustRoot;
use eachform_protocol::utc::UnixSeconds;
use eachform_protocol::{
    ArtifactDescriptor, ContractBundle, Document, FeatureManifest, InstallationIndex, decode,
    digest_bytes, installation_index_for,
};

use super::fetch::blob_matches;
use super::{Candidate, MAX_BLOB_BYTES, Refusal, verify_artifact};
use crate::api::{Active, Lease};
use crate::installations::{
    Header, InstallationEntry, Installations, LoadedFeature, contract_schemas,
    verify_feature_bundle,
};
use crate::managed::store::Store;
use crate::sandbox::SandboxEngine;

/// What a built generation references (for garbage collection).
#[derive(Debug, Default, Clone)]
pub(crate) struct References {
    pub(crate) artifacts: BTreeSet<String>,
    pub(crate) blobs: BTreeSet<String>,
}

/// Builds the verified generation of `candidate` from `store` (blocking: hashes, writes the
/// staging bundles and compiles guards). See the module docs.
pub(crate) fn build(
    store: &Store,
    candidate: &Candidate,
    trust: &TrustRoot,
    now: UnixSeconds,
    engine: &SandboxEngine,
) -> Result<(Active, References), Refusal> {
    let snapshot = &candidate.snapshot.payload;
    let generation = snapshot.generation;
    let refuse =
        |code: &'static str, message: String| Refusal::new(code, message, Some(generation));
    let staging = store
        .staging(generation)
        .map_err(|error| refuse("cache_failed", error))?;
    let built = build_in(store, candidate, trust, now, engine, &staging);
    store.drop_staging(&staging);
    let (installations, references) = built?;
    let lease = Lease {
        not_after: candidate.not_after,
        not_after_text: snapshot.not_after.clone(),
        snapshot_digest: candidate.digest().to_owned(),
        index_envelope: candidate.index_envelope.clone(),
    };
    Ok((Active::managed(installations, lease), references))
}

fn build_in(
    store: &Store,
    candidate: &Candidate,
    trust: &TrustRoot,
    now: UnixSeconds,
    engine: &SandboxEngine,
    staging: &Path,
) -> Result<(Installations, References), Refusal> {
    let snapshot = &candidate.snapshot.payload;
    let generation = snapshot.generation;
    let refuse =
        |code: &'static str, message: String| Refusal::new(code, message, Some(generation));
    let mut references = References::default();

    // The contract.
    let contract_digest = &snapshot.contract.digest;
    let contract_max = Document::ContractBundle.limits().max_bytes as u64;
    let bytes = store.blob(contract_digest, contract_max).map_err(|error| {
        refuse(
            "blob_not_found",
            format!("contract {contract_digest}: {error}"),
        )
    })?;
    if digest_bytes(&bytes).as_str() != contract_digest {
        return Err(refuse(
            "blob_mismatch",
            format!("contract {contract_digest}: the cached bytes do not match the digest"),
        ));
    }
    references.blobs.insert(contract_digest.clone());
    let contract: ContractBundle = decode(&bytes).map_err(|error| {
        refuse(
            "contract_invalid",
            format!("contract {contract_digest}: {error}"),
        )
    })?;
    if contract.app_id != snapshot.app || contract.environment != snapshot.environment.name {
        return Err(refuse(
            "contract_mismatch",
            format!(
                "contract {contract_digest} is for app `{}` environment `{}`, the snapshot for `{}` `{}`",
                contract.app_id, contract.environment, snapshot.app, snapshot.environment.name
            ),
        ));
    }
    let schemas = contract_schemas(&contract).map_err(|error| {
        refuse(
            "contract_invalid",
            format!("contract {contract_digest}: {error}"),
        )
    })?;

    // Every artifact, verified into a feature.
    let mut features: BTreeMap<&str, (ArtifactDescriptor, Arc<LoadedFeature>)> = BTreeMap::new();
    for digest in &snapshot.artifacts {
        let max = Document::SignedEnvelope.limits().max_bytes;
        let bytes = store
            .artifact(digest, max)
            .map_err(|error| refuse("cache_failed", error))?
            .ok_or_else(|| {
                refuse(
                    "artifact_not_found",
                    format!("artifact {digest} is not cached"),
                )
            })?;
        let descriptor = verify_artifact(&bytes, digest, &snapshot.app, trust, now, generation)?;
        references.artifacts.insert(digest.clone());
        let hex = digest.trim_start_matches("sha256:");
        let dir = staging.join(hex);
        for (path, file) in &descriptor.files {
            let what = format!("artifact {digest} file `{path}`");
            let bytes = store
                .blob(&file.digest, file.size.min(MAX_BLOB_BYTES))
                .map_err(|error| refuse("blob_not_found", format!("{what}: {error}")))?;
            if !blob_matches(&bytes, &file.digest, file.size) {
                return Err(refuse(
                    "blob_mismatch",
                    format!("{what}: the cached bytes do not match its digest and size"),
                ));
            }
            references.blobs.insert(file.digest.clone());
            // Paths are checked by the descriptor's schema and semantic stages (relative,
            // 1–4 plain segments); write the verified bytes, never a link to the store.
            let target = dir.join(path);
            if let Some(parent) = target.parent() {
                std::fs::create_dir_all(parent)
                    .map_err(|error| refuse("cache_failed", format!("{what}: {error}")))?;
            }
            std::fs::write(&target, &bytes)
                .map_err(|error| refuse("cache_failed", format!("{what}: {error}")))?;
        }
        if descriptor.manifest.path != "manifest.json" {
            return Err(refuse(
                "bundle_invalid",
                format!(
                    "artifact {digest}: the manifest is `{}`, not manifest.json",
                    descriptor.manifest.path
                ),
            ));
        }
        let feature = verify_feature_bundle(&dir, &descriptor.feature, &contract, Some(engine))
            .map_err(|error| refuse("bundle_invalid", format!("artifact {digest}: {error}")))?;
        if feature.manifest().version != descriptor.version {
            return Err(refuse(
                "bundle_invalid",
                format!(
                    "artifact {digest}: the manifest version {} is not the artifact's {}",
                    feature.manifest().version,
                    descriptor.version
                ),
            ));
        }
        features.insert(digest.as_str(), (descriptor, Arc::new(feature)));
    }

    // The installations.
    let mut entries = Vec::with_capacity(snapshot.installations.len());
    for (index, installation) in snapshot.installations.iter().enumerate() {
        let at = format!("installations[{index}] (tenant `{}`)", installation.tenant);
        let Some((descriptor, feature)) = features.get(installation.artifact.as_str()) else {
            return Err(refuse(
                "installation_invalid",
                format!(
                    "{at}: artifact {} is not in the snapshot's artifacts",
                    installation.artifact
                ),
            ));
        };
        if descriptor.feature != installation.feature {
            return Err(refuse(
                "installation_invalid",
                format!(
                    "{at}: artifact {} is feature `{}`, the installation names `{}`",
                    installation.artifact, descriptor.feature, installation.feature
                ),
            ));
        }
        entries.push(InstallationEntry {
            at,
            tenant: installation.tenant.clone(),
            feature: Arc::clone(feature),
            grants: installation.grants.clone(),
            collections: installation.collections.clone(),
            // ADR-0017: exactly what the signed snapshot grants. Absent (a snapshot signed
            // before the member existed) is no operations, so a page that uses a collection with
            // an access class is withheld, as in local mode.
            operations: installation.granted_operations(),
            artifact: Some(installation.artifact.clone()),
        });
    }
    check_index(candidate, &features).map_err(|message| refuse("index_mismatch", message))?;
    let installations = Installations::assemble(
        Header {
            app_id: snapshot.app.clone(),
            environment: snapshot.environment.name.clone(),
            generation,
            digest: candidate.digest().to_owned(),
        },
        contract,
        schemas,
        entries,
    )
    .map_err(|error| refuse("installation_invalid", error.to_string()))?;
    Ok((installations, references))
}

/// The signed index must be exactly the index of the snapshot and its verified manifests
/// (P3X-4): the SDK treats a tenant or hook missing from a verified index as proof that no guard
/// exists during a runtime outage, so an index that omits one would let guarded operations
/// through. Deriving it here makes the index exactly as trustworthy as the snapshot.
fn check_index(
    candidate: &Candidate,
    features: &BTreeMap<&str, (ArtifactDescriptor, Arc<LoadedFeature>)>,
) -> Result<(), String> {
    let manifests: BTreeMap<String, FeatureManifest> = features
        .iter()
        .map(|(digest, (_, feature))| ((*digest).to_owned(), feature.manifest().clone()))
        .collect();
    let derived = installation_index_for(&candidate.snapshot.payload, &manifests)
        .map_err(|error| format!("cannot derive the snapshot's index: {error}"))?;
    if derived == candidate.index {
        return Ok(());
    }
    let tenants = |index: &InstallationIndex| -> BTreeSet<String> {
        index
            .tenants
            .iter()
            .map(|(tenant, entry)| {
                format!(
                    "{tenant}:{}:{}",
                    entry.hooks.join("+"),
                    entry.slots.join("+")
                )
            })
            .collect()
    };
    let (derived_tenants, signed_tenants) = (tenants(&derived), tenants(&candidate.index));
    let missing: Vec<&String> = derived_tenants.difference(&signed_tenants).collect();
    let extra: Vec<&String> = signed_tenants.difference(&derived_tenants).collect();
    Err(format!(
        "the signed installation index does not describe the snapshot's guards (missing {missing:?}, extra {extra:?})"
    ))
}
