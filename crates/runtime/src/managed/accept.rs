//! Snapshot acceptance (ADR-0008 rules 1–4 and `protocol/README.md`, Installations) and the
//! build of one verified generation.
//!
//! [`verify_candidate`] checks a sync response on its own: both envelopes verify under the trust
//! root at `now` (`verify_sync_response`), the snapshot is bound to this runtime's environment,
//! its protocol is supported, its lease has not ended, and the index belongs to it. The
//! generation rules need the runtime's history and are [`super::Syncer`]'s.
//!
//! [`fetch`] downloads what the candidate needs and the store lacks: the contract blob, every
//! artifact envelope (verified: purpose `artifact`, object digest = the referenced digest, the
//! snapshot's app) and every file blob of each artifact (digest and exact size checked before it
//! is stored). Blobs already in the store are re-hashed and fetched again if they do not match.
//!
//! [`build`] then works from the store alone (the same code restores a generation at start):
//! it re-verifies every artifact envelope and re-hashes every blob, writes each artifact's files
//! into a staging bundle directory and runs the local-mode verification on it
//! ([`verify_feature_bundle`]: manifest, file digests, contract requirements, guard modules
//! through the sandbox, UI trees, storage), checks the contract, and assembles the installations
//! (grants and collections within what each feature requests and the contract declares,
//! [`Installations::assemble`]). Before assembling, it derives the installation index from the
//! snapshot and the verified manifests and refuses the generation (`index_mismatch`) unless it
//! equals the signed index, which the runtime serves to the SDK's outage bypass. The result is
//! a complete [`Active`] or a [`Refusal`].

use std::collections::{BTreeMap, BTreeSet};
use std::path::Path;
use std::sync::Arc;

use eachform_protocol::signature::{
    RuntimeSyncResponse, SignatureError, TrustRoot, Verified, verify_envelope, verify_sync_response,
};
use eachform_protocol::utc::{UnixSeconds, parse_utc_seconds};
use eachform_protocol::{
    ArtifactDescriptor, ContractBundle, Document, FeatureManifest, InstallationIndex,
    InstallationSnapshot, PROTOCOL_VERSION, canonical_json, decode, digest_bytes,
    installation_index_for,
};
use hyper::body::Bytes;

use super::client::{Client, ClientError};
use super::store::Store;
use crate::api::{Active, Lease};
use crate::installations::{
    Header, InstallationEntry, Installations, LoadedFeature, contract_schemas,
    verify_feature_bundle,
};
use crate::sandbox::{SandboxEngine, sanitize_detail};

/// A cached artifact envelope whose certificate ends within this window is fetched again: the
/// control plane re-signs installed artifacts under each new online certificate (ADR-0008), so
/// a runtime picks up the newer envelope before the old one stops verifying.
pub(crate) const ENVELOPE_RENEW_SECONDS: UnixSeconds = 14 * 86_400;

/// Largest blob (an artifact file), as the `artifact-descriptor` schema allows.
pub(crate) const MAX_BLOB_BYTES: u64 = eachform_protocol::MAX_BLOB_BYTES;

/// Why a generation was not activated: reported in the next ack's `lastError`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Refusal {
    /// Error code (`^[a-z][a-z0-9_]{0,63}$`).
    pub code: &'static str,
    /// Plain-text detail (a protocol `message`).
    pub message: String,
    /// The generation it concerned, if known.
    pub generation: Option<u64>,
}

impl Refusal {
    pub(crate) fn new(
        code: &'static str,
        message: impl AsRef<str>,
        generation: Option<u64>,
    ) -> Self {
        Self {
            code,
            message: protocol_message(message.as_ref()),
            generation,
        }
    }

    fn signature(error: &SignatureError, what: &str, generation: Option<u64>) -> Self {
        Self::new(error.code(), format!("{what}: {error}"), generation)
    }

    fn transport(error: &ClientError, what: &str, generation: u64) -> Self {
        let code = match error {
            ClientError::Status(_) => "control_plane_error",
            ClientError::Transport(_) | ClientError::TooLarge(_) => "download_failed",
        };
        Self::new(code, format!("{what}: {error}"), Some(generation))
    }
}

impl std::fmt::Display for Refusal {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{}: {}", self.code, self.message)
    }
}

/// A protocol `message`: one line without control or invisible characters, at most 500 code
/// points.
pub(crate) fn protocol_message(text: &str) -> String {
    let clean = sanitize_detail(text);
    let mut message: String = clean.chars().take(480).collect();
    if message.len() < clean.len() {
        message.push('…');
    }
    message
}

/// A sync response that verified on its own.
#[derive(Debug, Clone)]
pub(crate) struct Candidate {
    /// The response bytes, persisted as received.
    pub(crate) bytes: Bytes,
    /// The verified snapshot.
    pub(crate) snapshot: Verified<InstallationSnapshot>,
    /// The index envelope, canonical JSON.
    pub(crate) index_envelope: Bytes,
    /// The verified index payload: [`build`] refuses the generation unless it is exactly the
    /// index derived from the snapshot and its manifests.
    pub(crate) index: InstallationIndex,
    /// `notAfter` in Unix seconds.
    pub(crate) not_after: UnixSeconds,
}

impl Candidate {
    pub(crate) fn generation(&self) -> u64 {
        self.snapshot.payload.generation
    }

    pub(crate) fn digest(&self) -> &str {
        self.snapshot.object_digest.as_str()
    }
}

/// Verifies a sync response for this runtime's environment at `now`. With `allow_expired` (a
/// restore at start) a snapshot whose lease ended is still returned, so the runtime reports
/// `expired` instead of `unknown`; a new snapshot whose lease ended is never activated.
pub(crate) fn verify_candidate(
    bytes: Bytes,
    trust: &TrustRoot,
    now: UnixSeconds,
    environment_id: &str,
    allow_expired: bool,
) -> Result<Candidate, Refusal> {
    let (snapshot, index) = verify_sync_response(&bytes, trust, now)
        .map_err(|error| Refusal::signature(&error, "snapshot", None))?;
    let generation = Some(snapshot.payload.generation);
    let payload = &snapshot.payload;
    if payload.environment.id != environment_id {
        return Err(Refusal::new(
            "wrong_environment",
            format!(
                "the snapshot is for environment {}, this runtime serves {environment_id}",
                payload.environment.id
            ),
            generation,
        ));
    }
    if payload.protocol != PROTOCOL_VERSION || index.payload.protocol != PROTOCOL_VERSION {
        return Err(Refusal::new(
            "protocol_unsupported",
            format!("protocol {} is not supported", payload.protocol),
            generation,
        ));
    }
    let index_payload = &index.payload;
    if index_payload.generation != payload.generation
        || index_payload.snapshot != snapshot.object_digest.as_str()
        || index_payload.environment != payload.environment
        || index_payload.app != payload.app
        || index_payload.not_after != payload.not_after
    {
        return Err(Refusal::new(
            "index_mismatch",
            "the installation index does not belong to the snapshot",
            generation,
        ));
    }
    let Some(not_after) = parse_utc_seconds(&payload.not_after) else {
        return Err(Refusal::new(
            "invalid_snapshot",
            "notAfter is not a time",
            generation,
        ));
    };
    if now >= not_after && !allow_expired {
        return Err(Refusal::new(
            "snapshot_expired",
            format!("the snapshot's lease ended at {}", payload.not_after),
            generation,
        ));
    }
    let response: RuntimeSyncResponse = decode(&bytes)
        .map_err(|error| Refusal::new("invalid_envelope", error.to_string(), generation))?;
    let index_envelope = canonical_json(&response.index)
        .map_err(|error| Refusal::new("invalid_envelope", error.to_string(), generation))?;
    Ok(Candidate {
        bytes,
        snapshot,
        index_envelope: Bytes::from(index_envelope),
        index: index.payload,
        not_after,
    })
}

/// Verifies an artifact envelope: purpose `artifact` (by payload type), signed under the trust
/// root at `now`, object digest = `digest`, built for `app`.
fn verify_artifact(
    bytes: &[u8],
    digest: &str,
    app: &str,
    trust: &TrustRoot,
    now: UnixSeconds,
    generation: u64,
) -> Result<ArtifactDescriptor, Refusal> {
    verify_artifact_until(bytes, digest, app, trust, now, generation)
        .map(|(descriptor, _)| descriptor)
}

/// [`verify_artifact`], also returning when the envelope's certificate ends.
fn verify_artifact_until(
    bytes: &[u8],
    digest: &str,
    app: &str,
    trust: &TrustRoot,
    now: UnixSeconds,
    generation: u64,
) -> Result<(ArtifactDescriptor, UnixSeconds), Refusal> {
    let what = format!("artifact {digest}");
    let verified = verify_envelope::<ArtifactDescriptor>(bytes, trust, now)
        .map_err(|error| Refusal::signature(&error, &what, Some(generation)))?;
    if verified.object_digest.as_str() != digest {
        return Err(Refusal::new(
            "artifact_digest_mismatch",
            format!(
                "{what}: the envelope holds artifact {}",
                verified.object_digest
            ),
            Some(generation),
        ));
    }
    if verified.payload.app != app {
        return Err(Refusal::new(
            "artifact_app_mismatch",
            format!("{what} is for app `{}`", verified.payload.app),
            Some(generation),
        ));
    }
    // Verification checked the certificate at `now`, so it has a parseable end; `now` is the
    // conservative fallback (renew at once).
    let not_after = verified
        .certificate
        .as_ref()
        .and_then(|certificate| parse_utc_seconds(&certificate.not_after))
        .unwrap_or(now);
    Ok((verified.payload, not_after))
}

/// Downloads and verifies an artifact envelope: its bytes, descriptor and certificate end.
async fn fetch_artifact(
    client: &Client,
    digest: &str,
    app: &str,
    trust: &TrustRoot,
    now: UnixSeconds,
    generation: u64,
) -> Result<(Bytes, ArtifactDescriptor, UnixSeconds), Refusal> {
    let bytes = client
        .artifact(digest)
        .await
        .map_err(|error| Refusal::transport(&error, &format!("artifact {digest}"), generation))?
        .ok_or_else(|| {
            Refusal::new(
                "artifact_not_found",
                format!("the control plane has no artifact {digest}"),
                Some(generation),
            )
        })?;
    let (descriptor, ends) = verify_artifact_until(&bytes, digest, app, trust, now, generation)?;
    Ok((bytes, descriptor, ends))
}

/// Whether `bytes` are the blob `digest` of exactly `size` bytes.
fn blob_matches(bytes: &[u8], digest: &str, size: u64) -> bool {
    bytes.len() as u64 == size && digest_bytes(bytes).as_str() == digest
}

/// Downloads what `candidate` needs and `store` lacks. See the module docs.
pub(crate) async fn fetch(
    client: &Client,
    store: &Store,
    candidate: &Candidate,
    trust: &TrustRoot,
    now: UnixSeconds,
) -> Result<(), Refusal> {
    let snapshot = &candidate.snapshot.payload;
    let generation = snapshot.generation;
    let storage = |error: String| Refusal::new("cache_failed", error, Some(generation));
    let contract_max = Document::ContractBundle.limits().max_bytes;
    fetch_blob(
        client,
        store,
        &snapshot.contract.digest,
        None,
        contract_max as u64,
        generation,
    )
    .await?;
    for digest in &snapshot.artifacts {
        let max = Document::SignedEnvelope.limits().max_bytes;
        // The newest envelope that verifies wins: a cached one that no longer verifies, or
        // whose certificate ends soon, is fetched again (the control plane re-signs installed
        // artifacts under each new certificate). A soon-ending one still serves when the
        // download fails or brings nothing newer.
        let held = store
            .artifact(digest, max)
            .ok()
            .flatten()
            .and_then(|bytes| {
                verify_artifact_until(&bytes, digest, &snapshot.app, trust, now, generation).ok()
            });
        let descriptor = match held {
            Some((descriptor, ends)) if ends - now > ENVELOPE_RENEW_SECONDS => descriptor,
            held => {
                let fetched =
                    fetch_artifact(client, digest, &snapshot.app, trust, now, generation).await;
                match (fetched, held) {
                    (Ok((bytes, descriptor, ends)), held)
                        if held.as_ref().is_none_or(|(_, held_ends)| ends > *held_ends) =>
                    {
                        store.put_artifact(digest, &bytes).map_err(storage)?;
                        descriptor
                    }
                    (_, Some((descriptor, ends))) => {
                        tracing::warn!(artifact = %digest, ends, "the cached artifact envelope's certificate ends soon and the control plane has no newer one");
                        descriptor
                    }
                    (Err(refusal), None) => return Err(refusal),
                    (Ok((_, descriptor, _)), None) => descriptor,
                }
            }
        };
        for (path, file) in &descriptor.files {
            fetch_blob(
                client,
                store,
                &file.digest,
                Some(file.size),
                MAX_BLOB_BYTES,
                generation,
            )
            .await
            .map_err(|mut refusal| {
                refusal.message = protocol_message(&format!(
                    "artifact {digest} file `{path}`: {}",
                    refusal.message
                ));
                refusal
            })?;
        }
    }
    Ok(())
}

/// Ensures the store holds blob `digest` (of exactly `size` bytes, when known).
async fn fetch_blob(
    client: &Client,
    store: &Store,
    digest: &str,
    size: Option<u64>,
    max: u64,
    generation: u64,
) -> Result<(), Refusal> {
    let limit = size.unwrap_or(max).min(max);
    let good = |bytes: &[u8]| {
        digest_bytes(bytes).as_str() == digest && size.is_none_or(|size| bytes.len() as u64 == size)
    };
    if store.has_blob(digest) && store.blob(digest, limit).is_ok_and(|bytes| good(&bytes)) {
        return Ok(());
    }
    let max_bytes = usize::try_from(limit).unwrap_or(usize::MAX);
    let bytes = client
        .blob(digest, max_bytes)
        .await
        .map_err(|error| Refusal::transport(&error, &format!("blob {digest}"), generation))?
        .ok_or_else(|| {
            Refusal::new(
                "blob_not_found",
                format!("the control plane has no blob {digest}"),
                Some(generation),
            )
        })?;
    if !good(&bytes) {
        return Err(Refusal::new(
            "blob_mismatch",
            format!(
                "blob {digest}: received {} bytes that do not match its digest or size",
                bytes.len()
            ),
            Some(generation),
        ));
    }
    store
        .put_blob(digest, &bytes)
        .map_err(|error| Refusal::new("cache_failed", error, Some(generation)))
}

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
            .map(|(tenant, hooks)| format!("{tenant}:{}", hooks.hooks.join("+")))
            .collect()
    };
    let (derived_tenants, signed_tenants) = (tenants(&derived), tenants(&candidate.index));
    let missing: Vec<&String> = derived_tenants.difference(&signed_tenants).collect();
    let extra: Vec<&String> = signed_tenants.difference(&derived_tenants).collect();
    Err(format!(
        "the signed installation index does not describe the snapshot's guards (missing {missing:?}, extra {extra:?})"
    ))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn messages_follow_the_protocol_rules() {
        let long = "x".repeat(2000);
        let message = protocol_message(&long);
        assert!(message.chars().count() <= 500);
        let message = protocol_message("a\nb\u{202e}c");
        assert!(!message.contains('\n') && !message.contains('\u{202e}'));
        assert_eq!(Refusal::new("replay", "m", Some(3)).generation, Some(3));
    }
}
