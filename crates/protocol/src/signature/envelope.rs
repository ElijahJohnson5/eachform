//! Signature documents: envelopes, key certificates, trust roots and key files.

use std::fmt;
use std::path::Path;

use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use zeroize::Zeroize;

use super::SIGNING_PREFIX;
use super::error::{KeyFileError, SignatureError};
use super::keys::read_limited;
use crate::artifacts::ArtifactDescriptor;
use crate::canonical::{Digest, digest_json};
use crate::decode;
use crate::documents::Document;
use crate::installations::{InstallationIndex, InstallationSnapshot};
use crate::types::WireDocument;

/// Signature algorithm. v1 has exactly one.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub enum SignatureAlg {
    /// SLH-DSA-SHA2-128s (FIPS 205), pure, with a context string.
    #[serde(rename = "slh-dsa-sha2-128s")]
    SlhDsaSha2_128s,
}

impl SignatureAlg {
    /// Wire name, e.g. `slh-dsa-sha2-128s`.
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::SlhDsaSha2_128s => "slh-dsa-sha2-128s",
        }
    }
}

/// What a signed envelope carries.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub enum PayloadType {
    /// A root-signed key certificate.
    #[serde(rename = "eachform/key-certificate")]
    KeyCertificate,
    /// An approved artifact descriptor.
    #[serde(rename = "eachform/artifact")]
    Artifact,
    /// An installation snapshot.
    #[serde(rename = "eachform/installation-snapshot")]
    InstallationSnapshot,
    /// An installation index.
    #[serde(rename = "eachform/installation-index")]
    InstallationIndex,
}

impl PayloadType {
    /// Every payload type.
    pub const ALL: [Self; 4] = [
        Self::KeyCertificate,
        Self::Artifact,
        Self::InstallationSnapshot,
        Self::InstallationIndex,
    ];

    /// Wire name, e.g. `eachform/artifact`. Also the FIPS 205 context string.
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::KeyCertificate => "eachform/key-certificate",
            Self::Artifact => "eachform/artifact",
            Self::InstallationSnapshot => "eachform/installation-snapshot",
            Self::InstallationIndex => "eachform/installation-index",
        }
    }

    /// Looks a payload type up by wire name.
    #[must_use]
    pub fn from_name(name: &str) -> Option<Self> {
        Self::ALL.into_iter().find(|kind| kind.as_str() == name)
    }

    /// The document the payload must be.
    #[must_use]
    pub const fn document(self) -> Document {
        match self {
            Self::KeyCertificate => Document::KeyCertificate,
            Self::Artifact => Document::ArtifactDescriptor,
            Self::InstallationSnapshot => Document::InstallationSnapshot,
            Self::InstallationIndex => Document::InstallationIndex,
        }
    }

    /// The certificate purpose that allows signing it; `None` for key certificates, which only
    /// roots sign.
    #[must_use]
    pub const fn purpose(self) -> Option<Purpose> {
        match self {
            Self::KeyCertificate => None,
            Self::Artifact => Some(Purpose::Artifact),
            Self::InstallationSnapshot => Some(Purpose::Snapshot),
            Self::InstallationIndex => Some(Purpose::Index),
        }
    }
}

/// What a certified online key may sign.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Purpose {
    /// `eachform/artifact`.
    Artifact,
    /// `eachform/installation-snapshot`.
    Snapshot,
    /// `eachform/installation-index`.
    Index,
}

/// The signature of an envelope.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SignatureBlock {
    /// Id of the signing key (a root for key certificates, the certified key otherwise).
    pub key_id: String,
    /// Algorithm.
    pub alg: SignatureAlg,
    /// Unpadded base64url of the signature.
    pub value: String,
}

/// A signed payload (`signed-envelope`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SignedEnvelope {
    /// Protocol major version (1).
    pub protocol: u32,
    /// What the payload is.
    pub payload_type: PayloadType,
    /// The payload document, embedded as JSON.
    pub payload: Map<String, Value>,
    /// The signature over the payload.
    pub signature: SignatureBlock,
    /// The signing key's certificate; absent exactly for key certificates.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub certificate: Option<Box<SignedEnvelope>>,
}

impl WireDocument for SignedEnvelope {
    const DOCUMENT: Document = Document::SignedEnvelope;
}

impl SignedEnvelope {
    /// Digest of the payload: the identity of the signed object (an artifact digest, a snapshot
    /// digest). Re-signing does not change it.
    ///
    /// # Errors
    ///
    /// Only if the payload cannot be canonicalized, which a decoded envelope never hits.
    pub fn object_digest(&self) -> Result<Digest, SignatureError> {
        digest_json(&self.payload).map_err(|err| SignatureError::invalid_payload(err.to_string()))
    }

    /// Digest of the whole envelope (signatures included), e.g. the sync `ETag`.
    ///
    /// # Errors
    ///
    /// Only if the envelope cannot be canonicalized.
    pub fn envelope_digest(&self) -> Result<Digest, SignatureError> {
        digest_json(self).map_err(|err| SignatureError::invalid_envelope(err.to_string()))
    }
}

/// A root-signed online key (`key-certificate`, payload type `eachform/key-certificate`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct KeyCertificate {
    /// Protocol major version (1).
    pub protocol: u32,
    /// Id of the certified key.
    pub key_id: String,
    /// Its algorithm.
    pub alg: SignatureAlg,
    /// Its public key, unpadded base64url.
    pub public_key: String,
    /// What it may sign.
    pub purposes: Vec<Purpose>,
    /// Start of validity (`utcSeconds`, inclusive).
    pub not_before: String,
    /// End of validity (`utcSeconds`, exclusive).
    pub not_after: String,
    /// Id of the root that signs it.
    pub issuer: String,
}

impl WireDocument for KeyCertificate {
    const DOCUMENT: Document = Document::KeyCertificate;
}

/// One trusted public key.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RootKey {
    /// Key id.
    pub key_id: String,
    /// Algorithm.
    pub alg: SignatureAlg,
    /// Public key, unpadded base64url.
    pub public_key: String,
}

/// Root public keys a runtime or SDK trusts (`trust-root`). Several allow rotation.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct TrustRoot {
    /// Protocol major version (1).
    pub protocol: u32,
    /// Trusted roots, unique by key id.
    pub roots: Vec<RootKey>,
}

impl WireDocument for TrustRoot {
    const DOCUMENT: Document = Document::TrustRoot;
}

impl TrustRoot {
    /// The root with `key_id`.
    #[must_use]
    pub fn find(&self, key_id: &str) -> Option<&RootKey> {
        self.roots.iter().find(|root| root.key_id == key_id)
    }

    /// Reads and validates a trust root file.
    ///
    /// # Errors
    ///
    /// [`KeyFileError::Io`] or [`KeyFileError::Invalid`].
    pub fn read(path: &Path) -> Result<Self, KeyFileError> {
        let bytes = read_limited(path, Document::TrustRoot)?;
        decode(&bytes).map_err(KeyFileError::Invalid)
    }
}

/// One public key file (`public-key`): what `eachform-keytool` exports for a key.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PublicKeyFile {
    /// Protocol major version (1).
    pub protocol: u32,
    /// Key id.
    pub key_id: String,
    /// Algorithm.
    pub alg: SignatureAlg,
    /// Public key, unpadded base64url.
    pub public_key: String,
}

impl WireDocument for PublicKeyFile {
    const DOCUMENT: Document = Document::PublicKey;
}

impl PublicKeyFile {
    /// The same key as a trust root entry.
    #[must_use]
    pub fn root_key(&self) -> RootKey {
        RootKey {
            key_id: self.key_id.clone(),
            alg: self.alg,
            public_key: self.public_key.clone(),
        }
    }
}

/// One private key file (`signing-key`). Never logged: `Debug` redacts the private key, and
/// dropping it wipes the private key text.
#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SigningKeyFile {
    /// Protocol major version (1).
    pub protocol: u32,
    /// Key id.
    pub key_id: String,
    /// Algorithm.
    pub alg: SignatureAlg,
    /// Private key (`SK.seed || SK.prf || PK.seed || PK.root`), unpadded base64url.
    pub private_key: String,
    /// Public key (`PK.seed || PK.root`), unpadded base64url.
    pub public_key: String,
}

impl WireDocument for SigningKeyFile {
    const DOCUMENT: Document = Document::SigningKey;
}

impl fmt::Debug for SigningKeyFile {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("SigningKeyFile")
            .field("key_id", &self.key_id)
            .field("alg", &self.alg)
            .field("private_key", &"<redacted>")
            .field("public_key", &self.public_key)
            .finish()
    }
}

impl Drop for SigningKeyFile {
    fn drop(&mut self) {
        self.private_key.zeroize();
    }
}

/// A document that is signed in an envelope.
pub trait SignedPayload: WireDocument {
    /// Its payload type.
    const PAYLOAD_TYPE: PayloadType;
}

impl SignedPayload for KeyCertificate {
    const PAYLOAD_TYPE: PayloadType = PayloadType::KeyCertificate;
}
impl SignedPayload for ArtifactDescriptor {
    const PAYLOAD_TYPE: PayloadType = PayloadType::Artifact;
}
impl SignedPayload for InstallationSnapshot {
    const PAYLOAD_TYPE: PayloadType = PayloadType::InstallationSnapshot;
}
impl SignedPayload for InstallationIndex {
    const PAYLOAD_TYPE: PayloadType = PayloadType::InstallationIndex;
}

/// The bytes that are signed: `eachform-signature-v1\n<payloadType>\n<canonical payload>`.
#[must_use]
pub fn signing_message(payload_type: PayloadType, canonical_payload: &[u8]) -> Vec<u8> {
    let mut message = format!("{SIGNING_PREFIX}\n{}\n", payload_type.as_str()).into_bytes();
    message.extend_from_slice(canonical_payload);
    message
}
