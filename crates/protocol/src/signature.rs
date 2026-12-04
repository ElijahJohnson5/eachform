//! Signed envelopes, key certificates and trust roots: SLH-DSA-SHA2-128s (FIPS 205), per
//! ADR-0010. Specified in `protocol/README.md` ("Signatures") and mirrored in
//! `@eachform/protocol/signature`; both assert `protocol/fixtures/signatures/`.
//!
//! An offline **root** key signs short-lived **key certificates** for online keys; an online key
//! signs artifacts, installation snapshots and installation indexes. Verifiers trust only root
//! public keys (a [`TrustRoot`]), and every non-certificate envelope carries its one certificate.
//!
//! The signed message is `adaptive-signature-v1\n<payloadType>\n<RFC 8785 payload>`, signed with
//! the payload type as the FIPS 205 context string. The object digest of an envelope is the
//! digest of its payload, so re-signing never changes an artifact's identity.
//!
//! This module is the only place that names the `slh-dsa` crate.

use std::fmt;
use std::io::Read as _;
use std::path::Path;

use rand_core::{Infallible, TryCryptoRng, TryRng};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use slh_dsa::{Sha2_128s, SigningKey, VerifyingKey};
use zeroize::{Zeroize, Zeroizing};

use crate::artifacts::ArtifactDescriptor;
use crate::canonical::{Digest, canonical_json, digest_json};
use crate::documents::Document;
use crate::encoding::{base64url_decode, base64url_encode};
use crate::error::{ProtocolError, Stage};
use crate::installations::{InstallationIndex, InstallationSnapshot};
use crate::limits::check_limits;
use crate::types::WireDocument;
use crate::utc::{UnixSeconds, parse_utc_seconds};
use crate::{decode, parse_document, validate_value};

// Protocol identity, not a missed rename: the `adaptive` names below are wire/signed identity
// and change only with a protocol version bump.
/// First line of every signed message (scheme version 1).
pub const SIGNING_PREFIX: &str = "adaptive-signature-v1";
/// SLH-DSA-SHA2-128s public key size.
pub const PUBLIC_KEY_BYTES: usize = 32;
/// SLH-DSA-SHA2-128s private key size (`SK.seed || SK.prf || PK.seed || PK.root`).
pub const PRIVATE_KEY_BYTES: usize = 64;
/// SLH-DSA-SHA2-128s signature size.
pub const SIGNATURE_BYTES: usize = 7856;
/// Bytes drawn from the OS RNG to generate a key (`SK.seed || SK.prf || PK.seed`).
pub const KEY_SEED_BYTES: usize = 48;
/// Longest validity window of a key certificate, in days (ADR-0010). There is no revocation
/// list, so a leaked online key stays usable until its certificate expires; verifiers refuse a
/// longer window (`invalid_certificate`, semantic stage) even when the root signed it.
pub const MAX_CERTIFICATE_LIFETIME_DAYS: i64 = 400;
/// [`MAX_CERTIFICATE_LIFETIME_DAYS`] in seconds: `notAfter - notBefore` may not exceed it.
pub const MAX_CERTIFICATE_LIFETIME_SECONDS: i64 = MAX_CERTIFICATE_LIFETIME_DAYS * 86_400;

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
    #[serde(rename = "adaptive/key-certificate")]
    KeyCertificate,
    /// An approved artifact descriptor.
    #[serde(rename = "adaptive/artifact")]
    Artifact,
    /// An installation snapshot.
    #[serde(rename = "adaptive/installation-snapshot")]
    InstallationSnapshot,
    /// An installation index.
    #[serde(rename = "adaptive/installation-index")]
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

    /// Wire name, e.g. `adaptive/artifact`. Also the FIPS 205 context string.
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::KeyCertificate => "adaptive/key-certificate",
            Self::Artifact => "adaptive/artifact",
            Self::InstallationSnapshot => "adaptive/installation-snapshot",
            Self::InstallationIndex => "adaptive/installation-index",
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
    /// `adaptive/artifact`.
    Artifact,
    /// `adaptive/installation-snapshot`.
    Snapshot,
    /// `adaptive/installation-index`.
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

/// A root-signed online key (`key-certificate`, payload type `adaptive/key-certificate`).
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

/// The bytes that are signed: `adaptive-signature-v1\n<payloadType>\n<canonical payload>`.
#[must_use]
pub fn signing_message(payload_type: PayloadType, canonical_payload: &[u8]) -> Vec<u8> {
    let mut message = format!("{SIGNING_PREFIX}\n{}\n", payload_type.as_str()).into_bytes();
    message.extend_from_slice(canonical_payload);
    message
}

// ---------------------------------------------------------------------------------------------
// Errors
// ---------------------------------------------------------------------------------------------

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

    fn invalid_envelope(message: impl Into<String>) -> Self {
        Self::InvalidEnvelope(ProtocolError::new(Stage::Schema, message))
    }

    fn invalid_payload(message: impl Into<String>) -> Self {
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

// ---------------------------------------------------------------------------------------------
// SLH-DSA-SHA2-128s
// ---------------------------------------------------------------------------------------------

/// An RNG over pre-drawn bytes, for [`SigningKey::new`]. Records an overrun instead of failing,
/// so a key built from too few bytes is detected and discarded.
struct SeedRng<'a> {
    bytes: &'a [u8],
    position: usize,
    overrun: bool,
}

impl TryRng for SeedRng<'_> {
    type Error = Infallible;

    fn try_next_u32(&mut self) -> Result<u32, Infallible> {
        let mut bytes = [0; 4];
        self.try_fill_bytes(&mut bytes)?;
        Ok(u32::from_le_bytes(bytes))
    }

    fn try_next_u64(&mut self) -> Result<u64, Infallible> {
        let mut bytes = [0; 8];
        self.try_fill_bytes(&mut bytes)?;
        Ok(u64::from_le_bytes(bytes))
    }

    fn try_fill_bytes(&mut self, out: &mut [u8]) -> Result<(), Infallible> {
        match self.bytes.get(self.position..self.position + out.len()) {
            Some(bytes) => {
                out.copy_from_slice(bytes);
                self.position += out.len();
            }
            None => {
                out.fill(0);
                self.overrun = true;
            }
        }
        Ok(())
    }
}

impl TryCryptoRng for SeedRng<'_> {}

/// Builds a key from `SK.seed || SK.prf || PK.seed` (FIPS 205 `slh_keygen_internal`).
fn key_from_seed(seed: &[u8; KEY_SEED_BYTES]) -> Option<SigningKey<Sha2_128s>> {
    let mut rng = SeedRng {
        bytes: seed,
        position: 0,
        overrun: false,
    };
    let key = SigningKey::<Sha2_128s>::new(&mut rng);
    (!rng.overrun && rng.position == KEY_SEED_BYTES).then_some(key)
}

/// Plain FIPS 205 SLH-DSA-SHA2-128s verification of `signature` over `message` with context
/// `context` (pure, not pre-hashed). `false` for keys or signatures of the wrong length or a
/// context over 255 bytes. Prefer [`verify_signature`], which builds the protocol's message.
#[must_use]
pub fn verify_fips205(public_key: &[u8], message: &[u8], context: &[u8], signature: &[u8]) -> bool {
    let (Ok(key), Ok(signature)) = (
        VerifyingKey::<Sha2_128s>::try_from(public_key),
        slh_dsa::Signature::<Sha2_128s>::try_from(signature),
    ) else {
        return false;
    };
    key.try_verify_with_context(message, context, &signature)
        .is_ok()
}

/// Verifies one SLH-DSA-SHA2-128s signature over the signing message of `payload_type` and the
/// canonical payload, with the payload type as context. `false` for keys or signatures of the
/// wrong length.
#[must_use]
pub fn verify_signature(
    public_key: &[u8],
    payload_type: PayloadType,
    canonical_payload: &[u8],
    signature: &[u8],
) -> bool {
    let message = signing_message(payload_type, canonical_payload);
    verify_fips205(
        public_key,
        &message,
        payload_type.as_str().as_bytes(),
        signature,
    )
}

/// Signs messages for one key. Implementations: [`FileSigner`] (a private key file, dev and
/// tests); a KMS or HSM signer later.
pub trait Signer: Send + Sync {
    /// The key's id.
    fn key_id(&self) -> &str;
    /// The key's algorithm.
    fn alg(&self) -> SignatureAlg;
    /// The raw public key.
    fn public_key(&self) -> &[u8];
    /// Signs `message` with FIPS 205 context `context`.
    ///
    /// # Errors
    ///
    /// [`SignError::Random`] or [`SignError::Signer`].
    fn sign(&self, message: &[u8], context: &[u8]) -> Result<Vec<u8>, SignError>;
}

/// An SLH-DSA-SHA2-128s key held in memory, loaded from or saved to a `signing-key` file.
pub struct FileSigner {
    key_id: String,
    key: SigningKey<Sha2_128s>,
    public_key: [u8; PUBLIC_KEY_BYTES],
    deterministic: bool,
}

impl fmt::Debug for FileSigner {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("FileSigner")
            .field("key_id", &self.key_id)
            .field("public_key", &base64url_encode(&self.public_key))
            .field("deterministic", &self.deterministic)
            .finish_non_exhaustive()
    }
}

impl FileSigner {
    fn from_key(key_id: &str, key: SigningKey<Sha2_128s>) -> Option<Self> {
        let public_key = key.as_ref().to_bytes();
        Some(Self {
            key_id: key_id.to_owned(),
            public_key: public_key.as_slice().try_into().ok()?,
            key,
            deterministic: false,
        })
    }

    /// A new key from the OS random number generator.
    ///
    /// # Errors
    ///
    /// [`SignError::Random`] if the OS RNG fails.
    pub fn generate(key_id: &str) -> Result<Self, SignError> {
        let mut seed = Zeroizing::new([0_u8; KEY_SEED_BYTES]);
        getrandom::fill(seed.as_mut_slice()).map_err(|_| SignError::Random)?;
        Self::from_seed(key_id, &seed).ok_or(SignError::Random)
    }

    /// The key derived from fixed seed bytes (`SK.seed || SK.prf || PK.seed`). For test
    /// fixtures only: anyone with the seed has the key.
    #[must_use]
    pub fn from_seed(key_id: &str, seed: &[u8; KEY_SEED_BYTES]) -> Option<Self> {
        key_from_seed(seed).and_then(|key| Self::from_key(key_id, key))
    }

    /// Signs without randomness (FIPS 205 deterministic variant), so the same message always
    /// gives the same signature. For reproducible fixtures; production signing is hedged.
    #[must_use]
    pub const fn deterministic(mut self) -> Self {
        self.deterministic = true;
        self
    }

    /// The key from a validated `signing-key` document. Re-derives the key from its seeds and
    /// refuses a file whose public key or `PK.root` does not belong to them.
    ///
    /// # Errors
    ///
    /// [`KeyFileError::Inconsistent`].
    pub fn from_key_file(file: &SigningKeyFile) -> Result<Self, KeyFileError> {
        let private =
            Zeroizing::new(base64url_decode(&file.private_key).ok_or(KeyFileError::Inconsistent)?);
        let mut seed = Zeroizing::new([0_u8; KEY_SEED_BYTES]);
        seed.copy_from_slice(
            private
                .get(..KEY_SEED_BYTES)
                .ok_or(KeyFileError::Inconsistent)?,
        );
        let signer = Self::from_seed(&file.key_id, &seed).ok_or(KeyFileError::Inconsistent)?;
        let derived = Zeroizing::new(signer.key.to_vec());
        if derived.as_slice() != private.as_slice()
            || base64url_encode(&signer.public_key) != file.public_key
        {
            return Err(KeyFileError::Inconsistent);
        }
        Ok(signer)
    }

    /// The `signing-key` document for this key.
    #[must_use]
    pub fn key_file(&self) -> SigningKeyFile {
        let private = Zeroizing::new(self.key.to_vec());
        SigningKeyFile {
            protocol: 1,
            key_id: self.key_id.clone(),
            alg: SignatureAlg::SlhDsaSha2_128s,
            private_key: base64url_encode(&private),
            public_key: base64url_encode(&self.public_key),
        }
    }

    /// The `public-key` document for this key.
    #[must_use]
    pub fn public_key_file(&self) -> PublicKeyFile {
        PublicKeyFile {
            protocol: 1,
            key_id: self.key_id.clone(),
            alg: SignatureAlg::SlhDsaSha2_128s,
            public_key: base64url_encode(&self.public_key),
        }
    }

    /// This key as a trust root entry.
    #[must_use]
    pub fn root_key(&self) -> RootKey {
        self.public_key_file().root_key()
    }

    /// Reads a private key file: refuses one that group or others can access (Unix), then
    /// validates it and checks the keys belong together.
    ///
    /// # Errors
    ///
    /// Any [`KeyFileError`].
    pub fn read(path: &Path) -> Result<Self, KeyFileError> {
        let bytes = Zeroizing::new(read_limited(path, Document::SigningKey)?);
        // Schema and parse errors may quote the offending value: part of the private key.
        let file: SigningKeyFile =
            decode(&bytes).map_err(|err| KeyFileError::Invalid(err.redacted()))?;
        Self::from_key_file(&file)
    }

    /// Writes this key to a new private key file, readable and writable by the owner only
    /// (mode 0600 on Unix). Never overwrites an existing file.
    ///
    /// # Errors
    ///
    /// [`KeyFileError::Io`], e.g. when the file exists.
    pub fn write(&self, path: &Path) -> Result<(), KeyFileError> {
        let file = self.key_file();
        let bytes = Zeroizing::new(
            serde_json::to_vec_pretty(&file)
                .map_err(|err| KeyFileError::Io(std::io::Error::other(err)))?,
        );
        write_new_private(path, &bytes)
    }
}

impl Signer for FileSigner {
    fn key_id(&self) -> &str {
        &self.key_id
    }

    fn alg(&self) -> SignatureAlg {
        SignatureAlg::SlhDsaSha2_128s
    }

    fn public_key(&self) -> &[u8] {
        &self.public_key
    }

    fn sign(&self, message: &[u8], context: &[u8]) -> Result<Vec<u8>, SignError> {
        let signature = if self.deterministic {
            self.key.try_sign_with_context(message, context, None)
        } else {
            let mut randomness = Zeroizing::new([0_u8; 16]);
            getrandom::fill(randomness.as_mut_slice()).map_err(|_| SignError::Random)?;
            self.key
                .try_sign_with_context(message, context, Some(randomness.as_slice()))
        };
        signature
            .map(|signature| signature.to_vec())
            .map_err(|err| SignError::Signer(err.to_string()))
    }
}

/// Reads at most the document's byte limit (plus one, to detect more) from a regular file.
fn read_limited(path: &Path, document: Document) -> Result<Vec<u8>, KeyFileError> {
    let file = std::fs::File::open(path)?;
    let metadata = file.metadata()?;
    if !metadata.is_file() {
        return Err(KeyFileError::NotAFile);
    }
    if document == Document::SigningKey {
        check_private_mode(&metadata)?;
    }
    let limit = document.limits().max_bytes;
    let mut bytes = Vec::with_capacity(limit.min(64 * 1024));
    file.take(limit as u64 + 1).read_to_end(&mut bytes)?;
    Ok(bytes)
}

#[cfg(unix)]
fn check_private_mode(metadata: &std::fs::Metadata) -> Result<(), KeyFileError> {
    use std::os::unix::fs::PermissionsExt as _;
    let mode = metadata.permissions().mode() & 0o777;
    if mode & 0o077 == 0 {
        Ok(())
    } else {
        Err(KeyFileError::Permissions(mode))
    }
}

#[cfg(not(unix))]
fn check_private_mode(_metadata: &std::fs::Metadata) -> Result<(), KeyFileError> {
    Ok(())
}

/// Creates `path` (never overwriting) with mode 0600 on Unix and writes `bytes`.
pub(crate) fn write_new_private(path: &Path, bytes: &[u8]) -> Result<(), KeyFileError> {
    use std::io::Write as _;
    let mut options = std::fs::OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt as _;
        options.mode(0o600);
    }
    let mut file = options.open(path)?;
    file.write_all(bytes)?;
    file.write_all(b"\n")?;
    file.sync_all()?;
    Ok(())
}

// ---------------------------------------------------------------------------------------------
// Signing
// ---------------------------------------------------------------------------------------------

fn certificate_payload(certificate: &SignedEnvelope) -> Result<KeyCertificate, String> {
    if certificate.payload_type != PayloadType::KeyCertificate {
        return Err("the certificate is not an adaptive/key-certificate envelope".to_owned());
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

// ---------------------------------------------------------------------------------------------
// Verification
// ---------------------------------------------------------------------------------------------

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
fn verify_certificate(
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
