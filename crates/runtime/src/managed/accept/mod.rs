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

mod build;
mod fetch;

pub(crate) use build::{References, build};
pub(crate) use fetch::fetch;

use eachform_protocol::signature::{
    RuntimeSyncResponse, SignatureError, TrustRoot, Verified, verify_envelope, verify_sync_response,
};
use eachform_protocol::utc::{UnixSeconds, parse_utc_seconds};
use eachform_protocol::{
    ArtifactDescriptor, InstallationIndex, InstallationSnapshot, PROTOCOL_VERSION, canonical_json,
    decode,
};
use hyper::body::Bytes;

use super::client::ClientError;
use crate::sandbox::sanitize_detail;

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
