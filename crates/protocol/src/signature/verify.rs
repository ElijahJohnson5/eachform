//! Verification.

use serde::{Deserialize, Serialize};

use super::envelope::{
    KeyCertificate, PayloadType, SignatureBlock, SignedEnvelope, SignedPayload, TrustRoot,
};
use super::error::SignatureError;
use super::keys::verify_signature;
use super::{PUBLIC_KEY_BYTES, SIGNATURE_BYTES};
use crate::canonical::{Digest, canonical_json};
use crate::documents::Document;
use crate::encoding::base64url_decode;
use crate::error::{ProtocolError, Stage};
use crate::installations::{InstallationIndex, InstallationSnapshot};
use crate::limits::check_limits;
use crate::types::WireDocument;
use crate::utc::{UnixSeconds, parse_utc_seconds};
use crate::{decode, parse_document, validate_value};

/// A verified envelope.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Verified<T> {
    /// The decoded payload.
    pub payload: T,
    /// Digest of the payload: the object's identity.
    pub object_digest: Digest,
    /// Digest of the whole envelope.
    pub envelope_digest: Digest,
    /// Id of the key that signed the payload.
    pub key_id: String,
    /// Id of the trusted root the chain ends in.
    pub root_key_id: String,
    /// The online key's certificate (`None` for a key certificate envelope).
    pub certificate: Option<KeyCertificate>,
}

fn signature_bytes(block: &SignatureBlock) -> Option<Vec<u8>> {
    base64url_decode(&block.value).filter(|bytes| bytes.len() == SIGNATURE_BYTES)
}

fn public_key_bytes(text: &str) -> Option<Vec<u8>> {
    base64url_decode(text).filter(|bytes| bytes.len() == PUBLIC_KEY_BYTES)
}

/// Verifies a key certificate envelope under `trust` at time `now`: a trusted root signed it,
/// its payload is a valid certificate naming that root, and `notBefore <= now < notAfter`.
pub(super) fn verify_certificate(
    envelope: &SignedEnvelope,
    trust: &TrustRoot,
    now: UnixSeconds,
) -> Result<(KeyCertificate, String), SignatureError> {
    let root = trust
        .find(&envelope.signature.key_id)
        .ok_or(SignatureError::UnknownRoot)?;
    if root.alg != envelope.signature.alg {
        return Err(SignatureError::AlgorithmMismatch);
    }
    let canonical = canonical_json(&envelope.payload)
        .map_err(|err| SignatureError::invalid_envelope(err.to_string()))?;
    check_limits(&canonical, Document::KeyCertificate.limits())
        .map_err(SignatureError::InvalidCertificate)?;
    let (Some(key), Some(signature)) = (
        public_key_bytes(&root.public_key),
        signature_bytes(&envelope.signature),
    ) else {
        return Err(SignatureError::CertificateSignatureInvalid);
    };
    if !verify_signature(&key, PayloadType::KeyCertificate, &canonical, &signature) {
        return Err(SignatureError::CertificateSignatureInvalid);
    }
    let certificate: KeyCertificate =
        decode(&canonical).map_err(SignatureError::InvalidCertificate)?;
    if certificate.issuer != root.key_id {
        return Err(SignatureError::IssuerMismatch);
    }
    let (Some(not_before), Some(not_after)) = (
        parse_utc_seconds(&certificate.not_before),
        parse_utc_seconds(&certificate.not_after),
    ) else {
        return Err(SignatureError::InvalidCertificate(ProtocolError::new(
            Stage::Semantic,
            "invalid validity times",
        )));
    };
    if now < not_before {
        return Err(SignatureError::CertificateNotYetValid);
    }
    if now >= not_after {
        return Err(SignatureError::CertificateExpired);
    }
    Ok((certificate, root.key_id.clone()))
}

/// Verifies an already-parsed envelope as payload `T` under `trust` at `now` (Unix seconds).
/// The envelope is re-validated as a `signed-envelope` first, so a hand-built value gets the
/// same checks as bytes.
///
/// # Errors
///
/// The first failing check, in this order: [`SignatureError::InvalidEnvelope`],
/// [`SignatureError::WrongPayloadType`], then the certificate (`unknown_root`, `alg_mismatch`,
/// `certificate_signature_invalid`, `invalid_certificate`, `issuer_mismatch`,
/// `certificate_not_yet_valid`, `certificate_expired`), [`SignatureError::WrongPurpose`],
/// [`SignatureError::KeyMismatch`], the payload size ([`SignatureError::InvalidPayload`] at
/// stage limits), [`SignatureError::SignatureInvalid`], and [`SignatureError::InvalidPayload`].
pub fn verify_envelope_value<T: SignedPayload>(
    envelope: &SignedEnvelope,
    trust: &TrustRoot,
    now: UnixSeconds,
) -> Result<Verified<T>, SignatureError> {
    let value = serde_json::to_value(envelope)
        .map_err(|err| SignatureError::invalid_envelope(err.to_string()))?;
    validate_value(Document::SignedEnvelope, &value).map_err(SignatureError::InvalidEnvelope)?;
    if envelope.payload_type != T::PAYLOAD_TYPE {
        return Err(SignatureError::WrongPayloadType {
            expected: T::PAYLOAD_TYPE,
            found: envelope.payload_type,
        });
    }
    let (certificate, key, root_key_id) = match (T::PAYLOAD_TYPE.purpose(), &envelope.certificate) {
        (None, _) => {
            let (_, root_key_id) = verify_certificate(envelope, trust, now)?;
            let canonical = canonical_json(&envelope.payload)
                .map_err(|err| SignatureError::invalid_payload(err.to_string()))?;
            return Ok(Verified {
                payload: decode::<T>(&canonical).map_err(SignatureError::InvalidPayload)?,
                object_digest: envelope.object_digest()?,
                envelope_digest: envelope.envelope_digest()?,
                key_id: envelope.signature.key_id.clone(),
                root_key_id,
                certificate: None,
            });
        }
        (Some(_), None) => {
            return Err(SignatureError::InvalidEnvelope(ProtocolError::new(
                Stage::Semantic,
                "the envelope has no certificate",
            )));
        }
        (Some(purpose), Some(certificate_envelope)) => {
            let (certificate, root_key_id) = verify_certificate(certificate_envelope, trust, now)?;
            if !certificate.purposes.contains(&purpose) {
                return Err(SignatureError::WrongPurpose);
            }
            if envelope.signature.key_id != certificate.key_id {
                return Err(SignatureError::KeyMismatch);
            }
            if envelope.signature.alg != certificate.alg {
                return Err(SignatureError::AlgorithmMismatch);
            }
            let key = public_key_bytes(&certificate.public_key)
                .ok_or(SignatureError::SignatureInvalid)?;
            (certificate, key, root_key_id)
        }
    };
    let canonical = canonical_json(&envelope.payload)
        .map_err(|err| SignatureError::invalid_payload(err.to_string()))?;
    check_limits(&canonical, T::DOCUMENT.limits()).map_err(SignatureError::InvalidPayload)?;
    let signature = signature_bytes(&envelope.signature).ok_or(SignatureError::SignatureInvalid)?;
    if !verify_signature(&key, T::PAYLOAD_TYPE, &canonical, &signature) {
        return Err(SignatureError::SignatureInvalid);
    }
    let payload = decode::<T>(&canonical).map_err(SignatureError::InvalidPayload)?;
    Ok(Verified {
        payload,
        object_digest: envelope.object_digest()?,
        envelope_digest: envelope.envelope_digest()?,
        key_id: envelope.signature.key_id.clone(),
        root_key_id,
        certificate: Some(certificate),
    })
}

/// Verifies a `signed-envelope` from raw bytes as payload `T` under `trust` at `now` (Unix
/// seconds). Runs the envelope's limits, parse, schema and semantic stages first.
///
/// # Errors
///
/// See [`verify_envelope_value`].
pub fn verify_envelope<T: SignedPayload>(
    bytes: &[u8],
    trust: &TrustRoot,
    now: UnixSeconds,
) -> Result<Verified<T>, SignatureError> {
    let value =
        parse_document(Document::SignedEnvelope, bytes).map_err(SignatureError::InvalidEnvelope)?;
    let envelope: SignedEnvelope = serde_json::from_value(value).map_err(|err| {
        SignatureError::InvalidEnvelope(ProtocolError::new(Stage::Decode, err.to_string()))
    })?;
    verify_envelope_value(&envelope, trust, now)
}

/// `200` body of `GET /api/v1/runtime/snapshots/latest` (`runtime-sync-response`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RuntimeSyncResponse {
    /// The snapshot envelope.
    pub snapshot: SignedEnvelope,
    /// Its index envelope.
    pub index: SignedEnvelope,
}

impl WireDocument for RuntimeSyncResponse {
    const DOCUMENT: Document = Document::RuntimeSyncResponse;
}

/// Verifies a sync response from raw bytes: the document, then both envelopes under `trust` at
/// `now`. The semantic stage already bound the index to the snapshot (object digest, generation,
/// app, environment). The runtime's own acceptance rules (its environment, generations, lease)
/// come after this.
///
/// # Errors
///
/// [`SignatureError::InvalidEnvelope`] for a malformed document, otherwise the first envelope
/// error (snapshot first).
pub fn verify_sync_response(
    bytes: &[u8],
    trust: &TrustRoot,
    now: UnixSeconds,
) -> Result<(Verified<InstallationSnapshot>, Verified<InstallationIndex>), SignatureError> {
    let response: RuntimeSyncResponse = decode(bytes).map_err(SignatureError::InvalidEnvelope)?;
    let snapshot = verify_envelope_value(&response.snapshot, trust, now)?;
    let index = verify_envelope_value(&response.index, trust, now)?;
    Ok((snapshot, index))
}
