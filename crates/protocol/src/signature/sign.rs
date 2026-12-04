//! Signing.

use std::fmt;
use std::path::Path;

use serde_json::Value;

use super::SIGNATURE_BYTES;
use super::envelope::{
    KeyCertificate, PayloadType, SignatureBlock, SignedEnvelope, SignedPayload, TrustRoot,
    signing_message,
};
use super::error::{KeyFileError, SignError, SignatureError};
use super::keys::{FileSigner, Signer, read_limited, verify_signature};
use super::verify::verify_certificate;
use crate::canonical::canonical_json;
use crate::documents::Document;
use crate::encoding::base64url_encode;
use crate::error::{ProtocolError, Stage};
use crate::limits::check_limits;
use crate::utc::UnixSeconds;
use crate::{decode, validate_value};

fn certificate_payload(certificate: &SignedEnvelope) -> Result<KeyCertificate, String> {
    if certificate.payload_type != PayloadType::KeyCertificate {
        return Err("the certificate is not an eachform/key-certificate envelope".to_owned());
    }
    let bytes = canonical_json(&certificate.payload).map_err(|err| err.to_string())?;
    decode(&bytes).map_err(|err| err.to_string())
}

/// Signs `payload` (a JSON document of `payload_type`) into an envelope. The payload must pass
/// its document's schema and semantic checks. A key certificate is signed by a root with no
/// certificate and must name it as `issuer`; every other payload needs the signer's
/// certificate, which must certify this signer's key id, public key and algorithm for the
/// payload's purpose. Times are not checked here: the verifier checks them.
///
/// # Errors
///
/// Any [`SignError`].
pub fn sign_value(
    payload_type: PayloadType,
    payload: &Value,
    signer: &dyn Signer,
    certificate: Option<&SignedEnvelope>,
) -> Result<SignedEnvelope, SignError> {
    let canonical = canonical_json(payload).map_err(|err| {
        SignError::InvalidPayload(ProtocolError::new(Stage::Schema, err.to_string()))
    })?;
    // The same stages a verifier runs on the canonical payload.
    let document = payload_type.document();
    check_limits(&canonical, document.limits())
        .and_then(|()| validate_value(document, payload))
        .map_err(SignError::InvalidPayload)?;
    let public_key = base64url_encode(signer.public_key());
    match (payload_type.purpose(), certificate) {
        (None, None) => {
            if payload.get("issuer").and_then(Value::as_str) != Some(signer.key_id()) {
                return Err(SignError::CertificateMismatch(
                    "a key certificate's issuer must be the signing root".to_owned(),
                ));
            }
        }
        (None, Some(_)) => {
            return Err(SignError::CertificateMismatch(
                "a key certificate is signed by a root, without a certificate".to_owned(),
            ));
        }
        (Some(_), None) => {
            return Err(SignError::CertificateMismatch(
                "the signer's key certificate is required".to_owned(),
            ));
        }
        (Some(purpose), Some(certificate)) => {
            let cert = certificate_payload(certificate).map_err(SignError::CertificateMismatch)?;
            if cert.key_id != signer.key_id()
                || cert.public_key != public_key
                || cert.alg != signer.alg()
            {
                return Err(SignError::CertificateMismatch(format!(
                    "the certificate is for key {}, not for the signer {}",
                    cert.key_id,
                    signer.key_id()
                )));
            }
            if !cert.purposes.contains(&purpose) {
                return Err(SignError::CertificateMismatch(format!(
                    "the certificate does not allow {}",
                    payload_type.as_str()
                )));
            }
        }
    }
    let message = signing_message(payload_type, &canonical);
    let signature = signer.sign(&message, payload_type.as_str().as_bytes())?;
    if signature.len() != SIGNATURE_BYTES
        || !verify_signature(signer.public_key(), payload_type, &canonical, &signature)
    {
        return Err(SignError::Signer(
            "the signature does not verify under the signer's public key".to_owned(),
        ));
    }
    let Value::Object(members) = payload.clone() else {
        return Err(SignError::InvalidPayload(ProtocolError::new(
            Stage::Schema,
            "the payload is not an object",
        )));
    };
    Ok(SignedEnvelope {
        protocol: 1,
        payload_type,
        payload: members,
        signature: SignatureBlock {
            key_id: signer.key_id().to_owned(),
            alg: signer.alg(),
            value: base64url_encode(&signature),
        },
        certificate: certificate.map(|certificate| Box::new(certificate.clone())),
    })
}

/// Signs a typed payload. See [`sign_value`].
///
/// # Errors
///
/// Any [`SignError`].
pub fn sign_payload<T: SignedPayload>(
    payload: &T,
    signer: &dyn Signer,
    certificate: Option<&SignedEnvelope>,
) -> Result<SignedEnvelope, SignError> {
    let value = serde_json::to_value(payload).map_err(|err| {
        SignError::InvalidPayload(ProtocolError::new(Stage::Schema, err.to_string()))
    })?;
    sign_value(T::PAYLOAD_TYPE, &value, signer, certificate)
}

/// A root signs a key certificate.
///
/// # Errors
///
/// Any [`SignError`].
pub fn certify(
    certificate: &KeyCertificate,
    root: &dyn Signer,
) -> Result<SignedEnvelope, SignError> {
    sign_payload(certificate, root, None)
}

/// An online key with its root-signed certificate: what the control plane signs artifacts,
/// snapshots and indexes with. Built once at startup from key files (dev) or a KMS signer.
pub struct EnvelopeSigner {
    signer: Box<dyn Signer>,
    certificate: SignedEnvelope,
    key_certificate: KeyCertificate,
}

impl fmt::Debug for EnvelopeSigner {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("EnvelopeSigner")
            .field("key_id", &self.signer.key_id())
            .field("purposes", &self.key_certificate.purposes)
            .field("not_after", &self.key_certificate.not_after)
            .finish_non_exhaustive()
    }
}

impl EnvelopeSigner {
    /// Pairs `signer` with its certificate envelope. The certificate must be a valid key
    /// certificate for this signer's key id, public key and algorithm. Its root signature and
    /// validity are the verifier's to check; call [`Self::check`] against a trust root at
    /// startup.
    ///
    /// # Errors
    ///
    /// [`SignError::CertificateMismatch`].
    pub fn new(signer: Box<dyn Signer>, certificate: SignedEnvelope) -> Result<Self, SignError> {
        let key_certificate =
            certificate_payload(&certificate).map_err(SignError::CertificateMismatch)?;
        if certificate.certificate.is_some()
            || key_certificate.key_id != signer.key_id()
            || key_certificate.public_key != base64url_encode(signer.public_key())
            || key_certificate.alg != signer.alg()
        {
            return Err(SignError::CertificateMismatch(format!(
                "the certificate is for key {}, not for the signer {}",
                key_certificate.key_id,
                signer.key_id()
            )));
        }
        Ok(Self {
            signer,
            certificate,
            key_certificate,
        })
    }

    /// Reads a private key file (see [`FileSigner::read`]) and a certificate envelope file (as
    /// `eachform-keytool certify` writes it).
    ///
    /// # Errors
    ///
    /// [`KeyFileError`]; a certificate that does not match the key is
    /// [`KeyFileError::Inconsistent`].
    pub fn from_files(key: &Path, certificate: &Path) -> Result<Self, KeyFileError> {
        let signer = FileSigner::read(key)?;
        let bytes = read_limited(certificate, Document::SignedEnvelope)?;
        let certificate: SignedEnvelope = decode(&bytes).map_err(KeyFileError::Invalid)?;
        Self::new(Box::new(signer), certificate).map_err(|_| KeyFileError::Inconsistent)
    }

    /// Verifies this signer's certificate under `trust` at `now`, so a misconfigured or expired
    /// key fails at startup instead of producing envelopes nobody accepts.
    ///
    /// # Errors
    ///
    /// The certificate's [`SignatureError`].
    pub fn check(&self, trust: &TrustRoot, now: UnixSeconds) -> Result<(), SignatureError> {
        verify_certificate(&self.certificate, trust, now).map(|_| ())
    }

    /// The signing key's id.
    #[must_use]
    pub fn key_id(&self) -> &str {
        self.signer.key_id()
    }

    /// The certified key.
    #[must_use]
    pub const fn key_certificate(&self) -> &KeyCertificate {
        &self.key_certificate
    }

    /// The certificate envelope every signed envelope carries.
    #[must_use]
    pub const fn certificate(&self) -> &SignedEnvelope {
        &self.certificate
    }

    /// Signs a JSON payload of `payload_type` (artifact, snapshot or index) into an envelope
    /// with the certificate. See [`sign_value`].
    ///
    /// # Errors
    ///
    /// Any [`SignError`].
    pub fn sign_value(
        &self,
        payload_type: PayloadType,
        payload: &Value,
    ) -> Result<SignedEnvelope, SignError> {
        sign_value(
            payload_type,
            payload,
            self.signer.as_ref(),
            Some(&self.certificate),
        )
    }

    /// Signs a typed payload. See [`sign_value`].
    ///
    /// # Errors
    ///
    /// Any [`SignError`].
    pub fn sign<T: SignedPayload>(&self, payload: &T) -> Result<SignedEnvelope, SignError> {
        sign_payload(payload, self.signer.as_ref(), Some(&self.certificate))
    }
}
