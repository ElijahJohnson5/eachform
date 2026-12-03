//! The build's outputs on the wire: the protocol's `build-report` and unsigned
//! `artifact-descriptor` (`protocol/README.md`, Builds and artifacts), re-exported from
//! `adaptive_protocol`, and the helpers the worker builds them with.
//!
//! - A blob reference is the sha256 and size of the **exact bytes** uploaded ([`blob_ref`]). The
//!   worker writes JSON files and the report in canonical form, so those bytes are also the
//!   documents' canonical JSON, but nothing relies on that.
//! - Before a report or descriptor leaves the worker, [`check_report`] and
//!   [`check_descriptor`] run the protocol's four stages on its bytes, so the control plane is
//!   never sent a document it would refuse.

use std::collections::BTreeMap;

use adaptive_protocol::{canonical_json, decode, digest_bytes};

pub use adaptive_protocol::{
    ArtifactDescriptor, BlobRef, BuildOutcome as Outcome, BuildProvenance, BuildReport,
    BuildStage as Stage, DigestRef, ManifestRef, StageName, StageOutcome, TestOutcome, TestResult,
};

/// The `{ digest, size }` of exactly these bytes.
#[must_use]
pub fn blob_ref(bytes: &[u8]) -> BlobRef {
    BlobRef {
        digest: digest_bytes(bytes).as_str().to_owned(),
        size: bytes.len() as u64,
    }
}

/// The toolchain a build used, as the descriptor's `build.toolchain` map.
#[must_use]
pub fn toolchain(
    extism_js: &str,
    binaryen: &str,
    guest_sdk: &str,
    image: &str,
) -> BTreeMap<String, String> {
    [
        ("extism-js", extism_js),
        ("binaryen", binaryen),
        ("guest-sdk", guest_sdk),
        ("image", image),
    ]
    .into_iter()
    .map(|(name, version)| (name.to_owned(), version.to_owned()))
    .collect()
}

/// The descriptor's canonical JSON (what is signed; its digest is the artifact digest).
///
/// # Errors
///
/// Only if canonicalization fails (it cannot for this type).
pub fn descriptor_json(descriptor: &ArtifactDescriptor) -> Result<Vec<u8>, String> {
    canonical_json(descriptor).map_err(|e| e.to_string())
}

/// The artifact digest: the object digest of the descriptor.
///
/// # Errors
///
/// See [`descriptor_json`].
pub fn artifact_digest(descriptor: &ArtifactDescriptor) -> Result<String, String> {
    Ok(digest_bytes(&descriptor_json(descriptor)?)
        .as_str()
        .to_owned())
}

/// Runs the protocol's `build-report` stages on the report blob's bytes.
///
/// # Errors
///
/// The protocol error, as text.
pub fn check_report(bytes: &[u8]) -> Result<(), String> {
    decode::<BuildReport>(bytes)
        .map(drop)
        .map_err(|e| e.to_string())
}

/// Runs the protocol's `artifact-descriptor` stages (closed shape, 1–4 segment `.json`/`.wasm`
/// paths, the manifest entry, UUIDv7 build run id, toolchain bounds) on the descriptor.
///
/// # Errors
///
/// The protocol error, as text.
pub fn check_descriptor(descriptor: &ArtifactDescriptor) -> Result<(), String> {
    decode::<ArtifactDescriptor>(&descriptor_json(descriptor)?)
        .map(drop)
        .map_err(|e| e.to_string())
}
