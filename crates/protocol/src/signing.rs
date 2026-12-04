//! Signed requests on the runtime private API (host SDK → runtime), reference implementation.
//!
//! The scheme is specified in `protocol/README.md` ("Runtime private API") and mirrored in
//! `@eachform/protocol/signing`; both assert `protocol/fixtures/signing/vectors.json`.
//!
//! A request is signed with HMAC-SHA256 over the string to sign
//!
//! ```text
//! METHOD\nPATH\nTIMESTAMP\nNONCE\nBODY_SHA256_HEX\n
//! ```
//!
//! and sent with the `x-adaptive-*` headers. Every field is checked against a strict pattern
//! before it is joined, so no field can smuggle a newline into another field's position.
//!
//! The runtime authenticates its answer to a verified request with HMAC-SHA256 under a
//! response key derived from the same secret ([`ResponseKey::derive`], HKDF-SHA256) over
//!
//! ```text
//! adaptive-response-v1\nKEY_ID\nSTATUS\nMETHOD\nPATH\nTIMESTAMP\nNONCE\nBODY_SHA256_HEX\nRESPONSE_BODY_SHA256_HEX\n
//! ```
//!
//! sent as `x-adaptive-response-signature` ([`ResponseSigningInput`], [`sign_response`],
//! [`verify_response`]).

use std::collections::BTreeMap;
use std::fmt;

use hmac::{Hmac, KeyInit, Mac};
use sha2::{Digest as _, Sha256};

use crate::MAX_SAFE_INTEGER;

// Protocol identity, not a missed rename: the `adaptive` names below are wire/signed identity
// and change only with a protocol version bump.
/// Header carrying the key identifier.
pub const HEADER_KEY_ID: &str = "x-adaptive-key-id";
/// Header carrying the Unix time in milliseconds.
pub const HEADER_TIMESTAMP: &str = "x-adaptive-timestamp";
/// Header carrying the 128-bit nonce.
pub const HEADER_NONCE: &str = "x-adaptive-nonce";
/// Header carrying `v1=` + the lower-case hex HMAC-SHA256.
pub const HEADER_SIGNATURE: &str = "x-adaptive-signature";
/// Prefix of the signature header value (scheme version 1).
pub const SIGNATURE_PREFIX: &str = "v1=";
/// Response header carrying `v1=` + the lower-case hex HMAC-SHA256 of the response string to
/// sign under the response key. The response also echoes [`HEADER_KEY_ID`].
pub const HEADER_RESPONSE_SIGNATURE: &str = "x-adaptive-response-signature";
/// First line of the response string to sign (scheme version 1).
pub const RESPONSE_SIGNING_PREFIX: &str = "adaptive-response-v1";
/// HKDF-SHA256 salt of the response key (fixed, public, ASCII).
pub const RESPONSE_KEY_SALT: &[u8] = b"adaptive/v1";
/// HKDF-SHA256 info of the response key (ASCII).
pub const RESPONSE_KEY_INFO: &[u8] = b"adaptive/v1/response";
/// Largest accepted distance between the request timestamp and the receiver's clock.
pub const MAX_CLOCK_SKEW_MS: u64 = 30_000;
/// Smallest accepted secret.
pub const MIN_SECRET_BYTES: usize = 32;
/// Environment variable holding the runtime's keys (`id:hexsecret[,id:hexsecret]`).
pub const RUNTIME_KEYS_ENV: &str = "EACHFORM_RUNTIME_KEYS";

const MAX_PATH_BYTES: usize = 2048;

/// A signing input that does not match its pattern.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum SigningError {
    /// Method is not 1-16 upper-case ASCII letters.
    Method,
    /// Path is not an absolute origin-form path of at most 2048 bytes without query or fragment.
    Path,
    /// Timestamp is not a canonical decimal integer in `0..=2^53-1`.
    Timestamp,
    /// Nonce is not 32 lower-case hex characters.
    Nonce,
    /// Body hash is not 64 lower-case hex characters.
    BodySha256,
    /// Response status is not an HTTP status code (`100..=599`).
    Status,
    /// Response body hash is not 64 lower-case hex characters.
    ResponseBodySha256,
    /// Key ID does not match `^[a-z0-9-]{1,32}$`.
    KeyId,
    /// Secret is shorter than [`MIN_SECRET_BYTES`].
    Secret,
    /// `EACHFORM_RUNTIME_KEYS` is malformed or lists a key ID twice.
    RuntimeKeys,
}

impl SigningError {
    /// Stable field name, identical to the TypeScript `SigningError.field`.
    #[must_use]
    pub const fn field(self) -> &'static str {
        match self {
            Self::Method => "method",
            Self::Path => "path",
            Self::Timestamp => "timestamp",
            Self::Nonce => "nonce",
            Self::BodySha256 => "bodySha256",
            Self::Status => "status",
            Self::ResponseBodySha256 => "responseBodySha256",
            Self::KeyId => "keyId",
            Self::Secret => "secret",
            Self::RuntimeKeys => "runtimeKeys",
        }
    }
}

impl fmt::Display for SigningError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "invalid signing input: {}", self.field())
    }
}

impl std::error::Error for SigningError {}

fn is_lower_hex(value: &str, len: usize) -> bool {
    value.len() == len
        && value
            .bytes()
            .all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
}

fn is_method(method: &str) -> bool {
    (1..=16).contains(&method.len()) && method.bytes().all(|b| b.is_ascii_uppercase())
}

/// RFC 3986 `pchar` plus `/`, with well-formed percent-encodings. The first byte is `/`.
fn is_path(path: &str) -> bool {
    let bytes = path.as_bytes();
    if bytes.first() != Some(&b'/') || bytes.len() > MAX_PATH_BYTES {
        return false;
    }
    let mut i = 0;
    while i < bytes.len() {
        let b = bytes[i];
        if b == b'%' {
            let hex = |at: usize| bytes.get(at).is_some_and(u8::is_ascii_hexdigit);
            if !(hex(i + 1) && hex(i + 2)) {
                return false;
            }
            i += 3;
            continue;
        }
        let allowed = b.is_ascii_alphanumeric()
            || matches!(
                b,
                b'-' | b'.'
                    | b'_'
                    | b'~'
                    | b'!'
                    | b'$'
                    | b'&'
                    | b'\''
                    | b'('
                    | b')'
                    | b'*'
                    | b'+'
                    | b','
                    | b';'
                    | b'='
                    | b':'
                    | b'@'
                    | b'/'
            );
        if !allowed {
            return false;
        }
        i += 1;
    }
    true
}

/// Whether `key_id` is a valid key identifier (`^[a-z0-9-]{1,32}$`).
#[must_use]
pub fn is_key_id(key_id: &str) -> bool {
    (1..=32).contains(&key_id.len())
        && key_id
            .bytes()
            .all(|b| matches!(b, b'a'..=b'z' | b'0'..=b'9' | b'-'))
}

/// Lower-case hex sha256 of the raw body bytes (of nothing, for a request without a body).
#[must_use]
pub fn body_sha256_hex(body: &[u8]) -> String {
    to_hex(&Sha256::digest(body))
}

/// Parses a timestamp header: a canonical decimal integer (no sign, no leading zeros) up to
/// 2^53 - 1 milliseconds.
///
/// # Errors
///
/// [`SigningError::Timestamp`].
pub fn parse_timestamp(timestamp: &str) -> Result<u64, SigningError> {
    let canonical = !timestamp.is_empty()
        && timestamp.len() <= 16
        && timestamp.bytes().all(|b| b.is_ascii_digit())
        && (timestamp == "0" || !timestamp.starts_with('0'));
    if !canonical {
        return Err(SigningError::Timestamp);
    }
    timestamp
        .parse::<u64>()
        .ok()
        .filter(|value| *value <= MAX_SAFE_INTEGER)
        .ok_or(SigningError::Timestamp)
}

/// Whether a request timestamp is within [`MAX_CLOCK_SKEW_MS`] of `now_ms` (inclusive).
#[must_use]
pub const fn is_timestamp_fresh(timestamp_ms: u64, now_ms: u64) -> bool {
    timestamp_ms.abs_diff(now_ms) <= MAX_CLOCK_SKEW_MS
}

/// The canonical string to sign: the five fields, each followed by `\n`.
///
/// # Errors
///
/// The first field that does not match its pattern (see [`SigningError`]).
pub fn signing_string(
    method: &str,
    path: &str,
    timestamp: &str,
    nonce: &str,
    body_sha256_hex: &str,
) -> Result<String, SigningError> {
    if !is_method(method) {
        return Err(SigningError::Method);
    }
    if !is_path(path) {
        return Err(SigningError::Path);
    }
    parse_timestamp(timestamp)?;
    if !is_lower_hex(nonce, 32) {
        return Err(SigningError::Nonce);
    }
    if !is_lower_hex(body_sha256_hex, 64) {
        return Err(SigningError::BodySha256);
    }
    Ok(format!(
        "{method}\n{path}\n{timestamp}\n{nonce}\n{body_sha256_hex}\n"
    ))
}

fn mac(secret: &[u8], signing_string: &str) -> Result<Hmac<Sha256>, SigningError> {
    if secret.len() < MIN_SECRET_BYTES {
        return Err(SigningError::Secret);
    }
    let mut mac = Hmac::<Sha256>::new_from_slice(secret).map_err(|_| SigningError::Secret)?;
    mac.update(signing_string.as_bytes());
    Ok(mac)
}

/// The signature header value for `signing_string`: `v1=` + lower-case hex HMAC-SHA256.
///
/// # Errors
///
/// [`SigningError::Secret`] if the secret is shorter than [`MIN_SECRET_BYTES`].
pub fn sign(secret: &[u8], signing_string: &str) -> Result<String, SigningError> {
    let tag = mac(secret, signing_string)?.finalize().into_bytes();
    Ok(format!("{SIGNATURE_PREFIX}{}", to_hex(&tag)))
}

/// Whether `signature` is the valid header value for `signing_string`. The tag comparison is
/// constant time. A malformed header (wrong prefix, upper-case or wrong-length hex) or a short
/// secret is simply not valid.
#[must_use]
pub fn verify(secret: &[u8], signing_string: &str, signature: &str) -> bool {
    let Some(hex) = signature.strip_prefix(SIGNATURE_PREFIX) else {
        return false;
    };
    if !is_lower_hex(hex, 64) {
        return false;
    }
    let Some(tag) = from_hex(hex) else {
        return false;
    };
    mac(secret, signing_string).is_ok_and(|mac| mac.verify_slice(&tag).is_ok())
}

/// The key that MACs runtime responses: `HKDF-SHA256(salt = "adaptive/v1", IKM = secret,
/// info = "adaptive/v1/response", L = 32)` (RFC 5869). A response is never MACed with the raw
/// secret, which signs requests in v1. `Debug` does not show the key.
#[derive(Clone)]
pub struct ResponseKey {
    bytes: [u8; 32],
    /// HMAC keyed with `bytes`, cloned for each tag.
    mac: Hmac<Sha256>,
}

impl fmt::Debug for ResponseKey {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("ResponseKey(..)")
    }
}

impl PartialEq for ResponseKey {
    fn eq(&self, other: &Self) -> bool {
        self.bytes == other.bytes
    }
}

impl Eq for ResponseKey {}

impl ResponseKey {
    /// Derives the response key of `secret`.
    ///
    /// # Errors
    ///
    /// [`SigningError::Secret`] if the secret is shorter than [`MIN_SECRET_BYTES`].
    pub fn derive(secret: &[u8]) -> Result<Self, SigningError> {
        if secret.len() < MIN_SECRET_BYTES {
            return Err(SigningError::Secret);
        }
        let bytes = hkdf_sha256_32(RESPONSE_KEY_SALT, secret, RESPONSE_KEY_INFO)
            .ok_or(SigningError::Secret)?;
        let mac = Hmac::<Sha256>::new_from_slice(&bytes).map_err(|_| SigningError::Secret)?;
        Ok(Self { bytes, mac })
    }

    /// The key bytes. Secret: for test vectors only, never log them.
    #[must_use]
    pub const fn as_bytes(&self) -> &[u8; 32] {
        &self.bytes
    }
}

/// HKDF-SHA256 (RFC 5869) with a 32-byte output, which is the single expand block
/// `T(1) = HMAC(PRK, info || 0x01)` with `PRK = HMAC(salt, IKM)`.
fn hkdf_sha256_32(salt: &[u8], ikm: &[u8], info: &[u8]) -> Option<[u8; 32]> {
    let mut extract = Hmac::<Sha256>::new_from_slice(salt).ok()?;
    extract.update(ikm);
    let prk = extract.finalize().into_bytes();
    let mut expand = Hmac::<Sha256>::new_from_slice(&prk).ok()?;
    expand.update(info);
    expand.update(&[1]);
    expand.finalize().into_bytes().as_slice().try_into().ok()
}

/// The fields of a response string to sign: the response's status and body hash, bound to the
/// verified request it answers (key id, method, path, timestamp, nonce and body hash).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ResponseSigningInput<'a> {
    /// The key id the request was verified with (echoed in `x-adaptive-key-id`).
    pub key_id: &'a str,
    /// The response status, `100..=599`, written in decimal (three digits).
    pub status: u16,
    /// The request method.
    pub method: &'a str,
    /// The request path exactly as signed.
    pub path: &'a str,
    /// The request's `x-adaptive-timestamp`.
    pub timestamp: &'a str,
    /// The request's `x-adaptive-nonce`.
    pub nonce: &'a str,
    /// Lower-case hex SHA-256 of the request body bytes.
    pub request_body_sha256: &'a str,
    /// Lower-case hex SHA-256 of the response body bytes exactly as sent.
    pub response_body_sha256: &'a str,
}

impl ResponseSigningInput<'_> {
    /// The canonical response string to sign: `adaptive-response-v1` and the eight fields, each
    /// line followed by `\n`.
    ///
    /// # Errors
    ///
    /// The first field, in string order, that does not match its pattern.
    pub fn signing_string(&self) -> Result<String, SigningError> {
        if !is_key_id(self.key_id) {
            return Err(SigningError::KeyId);
        }
        if !(100..=599).contains(&self.status) {
            return Err(SigningError::Status);
        }
        let request = signing_string(
            self.method,
            self.path,
            self.timestamp,
            self.nonce,
            self.request_body_sha256,
        )?;
        if !is_lower_hex(self.response_body_sha256, 64) {
            return Err(SigningError::ResponseBodySha256);
        }
        Ok(format!(
            "{RESPONSE_SIGNING_PREFIX}\n{}\n{}\n{request}{}\n",
            self.key_id, self.status, self.response_body_sha256
        ))
    }
}

/// The `x-adaptive-response-signature` value for a response string to sign: `v1=` + lower-case
/// hex HMAC-SHA256 under `key`.
#[must_use]
pub fn sign_response(key: &ResponseKey, signing_string: &str) -> String {
    let tag = response_mac(key, signing_string).finalize().into_bytes();
    format!("{SIGNATURE_PREFIX}{}", to_hex(&tag))
}

/// Whether `signature` (the header value, `None` when the header is missing) is valid for the
/// response string to sign. The tag comparison is constant time. A missing or malformed header
/// (wrong prefix, upper-case or wrong-length hex) is simply not valid.
#[must_use]
pub fn verify_response(key: &ResponseKey, signing_string: &str, signature: Option<&str>) -> bool {
    let Some(hex) = signature.and_then(|value| value.strip_prefix(SIGNATURE_PREFIX)) else {
        return false;
    };
    if !is_lower_hex(hex, 64) {
        return false;
    }
    let Some(tag) = from_hex(hex) else {
        return false;
    };
    response_mac(key, signing_string).verify_slice(&tag).is_ok()
}

fn response_mac(key: &ResponseKey, signing_string: &str) -> Hmac<Sha256> {
    let mut mac = key.mac.clone();
    mac.update(signing_string.as_bytes());
    mac
}

/// Parses `EACHFORM_RUNTIME_KEYS`: `id:hexsecret[,id:hexsecret]` with no whitespace, key IDs
/// matching [`is_key_id`] and unique, secrets as lower-case hex of at least
/// [`MIN_SECRET_BYTES`] bytes.
///
/// # Errors
///
/// [`SigningError::RuntimeKeys`]. The error never includes the value, which holds secrets.
pub fn parse_runtime_keys(value: &str) -> Result<BTreeMap<String, Vec<u8>>, SigningError> {
    let mut keys = BTreeMap::new();
    for entry in value.split(',') {
        let (id, secret) = entry.split_once(':').ok_or(SigningError::RuntimeKeys)?;
        let secret_ok = secret.len() >= 2 * MIN_SECRET_BYTES
            && secret.len().is_multiple_of(2)
            && secret
                .bytes()
                .all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'));
        if !is_key_id(id) || !secret_ok {
            return Err(SigningError::RuntimeKeys);
        }
        let secret = from_hex(secret).ok_or(SigningError::RuntimeKeys)?;
        if keys.insert(id.to_owned(), secret).is_some() {
            return Err(SigningError::RuntimeKeys);
        }
    }
    Ok(keys)
}

fn to_hex(bytes: &[u8]) -> String {
    const DIGITS: &[u8; 16] = b"0123456789abcdef";
    let mut out = String::with_capacity(bytes.len() * 2);
    for byte in bytes {
        out.push(char::from(DIGITS[usize::from(byte >> 4)]));
        out.push(char::from(DIGITS[usize::from(byte & 0x0f)]));
    }
    out
}

fn from_hex(hex: &str) -> Option<Vec<u8>> {
    if !hex.len().is_multiple_of(2) {
        return None;
    }
    (0..hex.len())
        .step_by(2)
        .map(|i| u8::from_str_radix(hex.get(i..i + 2)?, 16).ok())
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn signs_and_verifies() {
        let secret = [7u8; 32];
        let input =
            signing_string("POST", "/v1/x", "1", &"a".repeat(32), &body_sha256_hex(b"")).unwrap();
        let signature = sign(&secret, &input).unwrap();
        assert!(verify(&secret, &input, &signature));
        assert!(!verify(&[8u8; 32], &input, &signature));
        assert_eq!(sign(&[7u8; 31], &input), Err(SigningError::Secret));
    }

    #[test]
    fn hkdf_matches_rfc_5869() {
        // A.1 and A.3: the first 32 bytes of the 42-byte OKM are T(1).
        let ikm = [0x0b; 22];
        let salt: Vec<u8> = (0..=0x0c).collect();
        let info: Vec<u8> = (0xf0..=0xf9).collect();
        assert_eq!(
            to_hex(&hkdf_sha256_32(&salt, &ikm, &info).unwrap()),
            "3cb25f25faacd57a90434f64d0362f2a2d2d0a90cf1a5a4c5db02d56ecc4c5bf"
        );
        assert_eq!(
            to_hex(&hkdf_sha256_32(&[], &ikm, &[]).unwrap()),
            "8da4e775a563c18f715f802a063c5a31b8a11f5c5ee1879ec3454e5f3c738d2d"
        );
    }

    #[test]
    fn the_response_key_is_not_the_secret() {
        let secret = [7u8; 32];
        let key = ResponseKey::derive(&secret).unwrap();
        assert_ne!(key.as_bytes(), &secret);
        assert_eq!(format!("{key:?}"), "ResponseKey(..)");
        assert_eq!(ResponseKey::derive(&[7u8; 31]), Err(SigningError::Secret));
    }

    #[test]
    fn empty_body_hash_is_the_sha256_of_nothing() {
        assert_eq!(
            body_sha256_hex(b""),
            "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"
        );
    }
}
