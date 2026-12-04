//! The management checks of a completed build's artifact descriptor (contracts §9), split out of
//! [`build_worker`](super::build_worker): everything the descriptor names must belong to the
//! leased run and have been uploaded under it, and its manifest must pin exactly its files.

use eachform_protocol::{ArtifactDescriptor, BlobRef, Document, FeatureManifest, FeatureStorage};
use serde_json::Value;

use crate::actions::build_worker::{ARTIFACT_EXTENSIONS, MAX_ARTIFACT_FILES, inputs, require_uploaded};
use crate::models::BuildRun;
use crate::support::errors::RegistryError;
use crate::support::names::Names;
use crate::support::{blobs, digest, json, paths};

/// Everything the artifact will be, checked against the leased run.
pub(crate) struct VerifiedArtifact {
    pub(crate) digest: String,
    pub(crate) descriptor: ArtifactDescriptor,
    pub(crate) manifest: Value,
    pub(crate) collections: Names,
}

/// The management checks on top of the protocol's `artifact-descriptor` stages: the descriptor
/// belongs to the leased run, every file was uploaded under it, and the manifest is a valid
/// feature manifest whose files are the descriptor's.
pub(crate) async fn verify_descriptor(
    run: &BuildRun,
    descriptor: &ArtifactDescriptor,
    report: &BlobRef,
) -> laravel::Result<VerifiedArtifact> {
    let (application, feature, draft, contract) = inputs(run).await?;
    let invalid = |message: &str| Err(RegistryError::invalid(format!("Descriptor: {message}")));
    if descriptor.app != application.slug || descriptor.feature != feature.slug {
        return invalid("app and feature must match the leased build");
    }
    if descriptor.source.digest != draft.source_digest || descriptor.contract.digest != contract.digest {
        return invalid("source and contract must match the leased build's inputs");
    }
    if descriptor.build.build_run_id != run.id.to_string() || &descriptor.build.report != report {
        return invalid("build must name this run and its report");
    }
    if descriptor.files.is_empty() || descriptor.files.len() > MAX_ARTIFACT_FILES {
        return invalid("files must list 1 to 128 files");
    }
    for (path, blob) in &descriptor.files {
        if !paths::is_bundle_path(path, 4, ARTIFACT_EXTENSIONS) {
            return invalid("files has an invalid path");
        }
        require_uploaded(run, blob).await?;
    }

    let manifest_ref = BlobRef {
        digest: descriptor.manifest.digest.clone(),
        size: descriptor.manifest.size,
    };
    if descriptor.manifest.path != "manifest.json" || descriptor.files.get("manifest.json") != Some(&manifest_ref) {
        return invalid("manifest must be files[\"manifest.json\"]");
    }

    let manifest_bytes = blobs::get(&manifest_ref.digest).await?;
    let manifest_value = json::protocol_document(Document::FeatureManifest, &manifest_bytes)?;
    let manifest: FeatureManifest = json::from_value(manifest_value.clone())?;
    if manifest.id != feature.slug || manifest.version != descriptor.version {
        return invalid("the manifest's id and version must match the descriptor");
    }
    let mut refs: Vec<&eachform_protocol::FileRef> = manifest
        .ui
        .values()
        .chain(manifest.logic.values())
        .chain(manifest.pages.values().map(|page| &page.ui))
        .collect();
    refs.extend(manifest.storage.iter());
    refs.extend(manifest.tests.iter());
    for file in refs {
        if descriptor.files.get(&file.path).map(|blob| &blob.digest) != Some(&file.digest) {
            return invalid("every manifest file must be in files with the same digest");
        }
    }

    let collections = match &manifest.storage {
        Some(storage) => {
            let bytes = blobs::get(&storage.digest).await?;
            let value = json::protocol_document(Document::FeatureStorage, &bytes)?;
            let storage: FeatureStorage = json::from_value(value)?;
            Names::new(storage.collections.into_keys())
        }
        None => Names::default(),
    };

    Ok(VerifiedArtifact {
        digest: digest::of_json(descriptor)?,
        descriptor: descriptor.clone(),
        manifest: manifest_value,
        collections,
    })
}
