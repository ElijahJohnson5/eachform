//! Errors.

use std::fmt;

use super::envelope::PayloadType;
use crate::error::{ProtocolError, Stage};

/// Why an envelope was rejected. [`SignatureError::code`] is stable and shared with the
/// TypeScript `SignatureError`; the fixtures assert it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum SignatureError {
    /// The envelope is not a valid `signed-envelope` (limits, parse, schema or semantic).
    InvalidEnvelope(ProtocolError),
    /// The payload type is not the one the caller expects.
    WrongPayloadType {
        /// What the caller expects.
        expected: PayloadType,
        /// What the envelope says.
        found: PayloadType,
    },
    /// The certificate's issuer (or a key certificate's signer) is not a trusted root.
    UnknownRoot,
    /// The algorithm of a signature does not match its key's.
    AlgorithmMismatch,
    /// The certificate's signature does not verify under the root.
    CertificateSignatureInvalid,
    /// The certificate payload is not a valid `key-certificate`.
    InvalidCertificate(ProtocolError),
    /// The certificate's `issuer` is not the root that signed it.
    IssuerMismatch,
    /// Verified before the certificate's `notBefore`.
    CertificateNotYetValid,
    /// Verified at or after the certificate's `notAfter`.
    CertificateExpired,
    /// The certificate does not allow this payload type.
    WrongPurpose,
    /// The envelope is signed by a key other than the certified one.
    KeyMismatch,
    /// The envelope's signature does not verify.
    SignatureInvalid,
    /// The payload is not a valid document of its type (limits, schema or semantic).
    InvalidPayload(ProtocolError),
}

impl SignatureError {
    /// Stable error code, e.g. `signature_invalid`.
    #[must_use]
    pub const fn code(&self) -> &'static str {
        match self {
            Self::InvalidEnvelope(_) => "invalid_envelope",
            Self::WrongPayloadType { .. } => "wrong_payload_type",
            Self::UnknownRoot => "unknown_root",
            Self::AlgorithmMismatch => "alg_mismatch",
            Self::CertificateSignatureInvalid => "certificate_signature_invalid",
            Self::InvalidCertificate(_) => "invalid_certificate",
            Self::IssuerMismatch => "issuer_mismatch",
            Self::CertificateNotYetValid => "certificate_not_yet_valid",
            Self::CertificateExpired => "certificate_expired",
            Self::WrongPurpose => "wrong_purpose",
            Self::KeyMismatch => "key_mismatch",
            Self::SignatureInvalid => "signature_invalid",
            Self::InvalidPayload(_) => "invalid_payload",
        }
    }

    /// The validation stage for the `invalid_*` errors.
    #[must_use]
    pub const fn stage(&self) -> Option<Stage> {
        match self {
            Self::InvalidEnvelope(err)
            | Self::InvalidCertificate(err)
            | Self::InvalidPayload(err) => Some(err.stage()),
            _ => None,
        }
    }

    pub(super) fn invalid_envelope(message: impl Into<String>) -> Self {
        Self::InvalidEnvelope(ProtocolError::new(Stage::Schema, message))
    }

    pub(super) fn invalid_payload(message: impl Into<String>) -> Self {
        Self::InvalidPayload(ProtocolError::new(Stage::Schema, message))
    }
}

impl fmt::Display for SignatureError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::InvalidEnvelope(err)
            | Self::InvalidCertificate(err)
            | Self::InvalidPayload(err) => {
                write!(f, "{}: {err}", self.code())
            }
            Self::WrongPayloadType { expected, found } => write!(
                f,
                "wrong_payload_type: expected {}, found {}",
                expected.as_str(),
                found.as_str()
            ),
            _ => f.write_str(self.code()),
        }
    }
}

impl std::error::Error for SignatureError {}

/// Why signing failed.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum SignError {
    /// The payload is not a valid document of its type; nothing invalid is ever signed.
    InvalidPayload(ProtocolError),
    /// The certificate is missing, present where it must not be, or does not certify this
    /// signer (key id, public key, algorithm or purpose), or a key certificate names another
    /// issuer than the signing root.
    CertificateMismatch(String),
    /// The OS random number generator failed.
    Random,
    /// The signer produced no valid signature.
    Signer(String),
}

impl fmt::Display for SignError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::InvalidPayload(err) => write!(f, "invalid payload: {err}"),
            Self::CertificateMismatch(message) => write!(f, "certificate mismatch: {message}"),
            Self::Random => f.write_str("the OS random number generator failed"),
            Self::Signer(message) => write!(f, "signer failed: {message}"),
        }
    }
}

impl std::error::Error for SignError {}

/// Why a key file could not be read or written.
#[derive(Debug)]
pub enum KeyFileError {
    /// File system error.
    Io(std::io::Error),
    /// A private key file is readable or writable by group or others (Unix mode shown).
    Permissions(u32),
    /// Not a regular file.
    NotAFile,
    /// The file is not a valid document.
    Invalid(ProtocolError),
    /// The private and public keys in the file do not belong together.
    Inconsistent,
}

impl fmt::Display for KeyFileError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Io(err) => write!(f, "{err}"),
            Self::Permissions(mode) => write!(
                f,
                "private key file mode is {mode:o}; it must not be accessible to group or others (chmod 600)"
            ),
            Self::NotAFile => f.write_str("not a regular file"),
            Self::Invalid(err) => write!(f, "invalid key file: {err}"),
            Self::Inconsistent => f.write_str("the private and public keys do not match"),
        }
    }
}

impl std::error::Error for KeyFileError {}

impl From<std::io::Error> for KeyFileError {
    fn from(err: std::io::Error) -> Self {
        Self::Io(err)
    }
}
