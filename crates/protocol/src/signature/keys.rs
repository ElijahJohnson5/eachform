//! SLH-DSA-SHA2-128s keys and signers.

use std::fmt;
use std::io::Read as _;
use std::path::Path;

use rand_core::{Infallible, TryCryptoRng, TryRng};
use slh_dsa::{Sha2_128s, SigningKey, VerifyingKey};
use zeroize::Zeroizing;

use super::envelope::{
    PayloadType, PublicKeyFile, RootKey, SignatureAlg, SigningKeyFile, signing_message,
};
use super::error::{KeyFileError, SignError};
use super::{KEY_SEED_BYTES, PUBLIC_KEY_BYTES};
use crate::decode;
use crate::documents::Document;
use crate::encoding::{base64url_decode, base64url_encode};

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
pub(super) fn read_limited(path: &Path, document: Document) -> Result<Vec<u8>, KeyFileError> {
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
