//! Signed-request authentication (draft `docs/plans/phase1-shared-contracts.md` §1).
//!
//! Every request except `GET /v1/health` carries:
//!
//! | Header                 | Value                                         |
//! | ---------------------- | --------------------------------------------- |
//! | `x-adaptive-key-id`    | `^[a-z0-9-]{1,32}$`                           |
//! | `x-adaptive-timestamp` | Unix time in milliseconds                     |
//! | `x-adaptive-nonce`     | 32 lowercase hex characters                   |
//! | `x-adaptive-signature` | `v1=` + lowercase hex HMAC-SHA256             |
//!
//! The string to sign is `METHOD`, `PATH` (no query), `timestamp`, `nonce` and the lowercase hex
//! sha256 of the raw body, each followed by `\n`. Secrets come from `ADAPTIVE_RUNTIME_KEYS`
//! (`id:hexsecret[,id:hexsecret]`, at least 32 bytes each) and are never logged or displayed.

use std::collections::BTreeMap;
use std::fmt;
use std::time::Duration;

use hmac::{Hmac, KeyInit, Mac};
use sha2::{Digest, Sha256};

/// Key id header.
pub const HEADER_KEY_ID: &str = "x-adaptive-key-id";
/// Timestamp header (Unix milliseconds).
pub const HEADER_TIMESTAMP: &str = "x-adaptive-timestamp";
/// Nonce header (32 lowercase hex).
pub const HEADER_NONCE: &str = "x-adaptive-nonce";
/// Signature header (`v1=<hex>`).
pub const HEADER_SIGNATURE: &str = "x-adaptive-signature";
/// Signature scheme prefix.
pub const SIGNATURE_PREFIX: &str = "v1=";
/// Environment variable holding the keys.
pub const KEYS_ENV: &str = "ADAPTIVE_RUNTIME_KEYS";
/// Shortest accepted secret.
pub const MIN_SECRET_BYTES: usize = 32;
/// Longest accepted secret (HMAC-SHA256's block size; longer keys are hashed anyway).
pub const MAX_SECRET_BYTES: usize = 64;
/// Most keys configured at once (rotation needs two).
pub const MAX_KEYS: usize = 16;
/// Allowed distance between the request timestamp and the runtime's clock.
pub const MAX_CLOCK_SKEW: Duration = Duration::from_secs(30);

type HmacSha256 = Hmac<Sha256>;

/// A shared secret. Its `Debug` output is redacted.
#[derive(Clone)]
struct Secret(Vec<u8>);

impl fmt::Debug for Secret {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("Secret(<redacted>)")
    }
}

/// The configured signing keys by key id. `Debug` lists the ids only.
#[derive(Clone, Default)]
pub struct Keys(BTreeMap<String, Secret>);

impl fmt::Debug for Keys {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_tuple("Keys")
            .field(&self.0.keys().collect::<Vec<_>>())
            .finish()
    }
}

/// Why `ADAPTIVE_RUNTIME_KEYS` was refused. Never contains secret material.
#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
pub enum KeysError {
    /// No key configured.
    #[error("no signing keys configured (set {KEYS_ENV}=id:hexsecret[,id:hexsecret])")]
    Empty,
    /// More than [`MAX_KEYS`].
    #[error("more than {MAX_KEYS} signing keys")]
    TooMany,
    /// Entry `index` (0-based) is not `id:hexsecret`.
    #[error("key entry {0} is not `id:hexsecret`")]
    Malformed(usize),
    /// Bad key id.
    #[error("key entry {0}: key id must match ^[a-z0-9-]{{1,32}}$")]
    BadId(usize),
    /// Secret is not hex or has the wrong length.
    #[error("key `{0}`: secret must be {MIN_SECRET_BYTES}-{MAX_SECRET_BYTES} bytes, hex-encoded")]
    BadSecret(String),
    /// Key id listed twice.
    #[error("key `{0}` is listed twice")]
    Duplicate(String),
}

impl Keys {
    /// Parses `id:hexsecret[,id:hexsecret]`.
    ///
    /// # Errors
    ///
    /// See [`KeysError`].
    pub fn parse(spec: &str) -> Result<Self, KeysError> {
        if spec.trim().is_empty() {
            return Err(KeysError::Empty);
        }
        let mut keys = BTreeMap::new();
        for (index, entry) in spec.split(',').map(str::trim).enumerate() {
            let (id, hex) = entry.split_once(':').ok_or(KeysError::Malformed(index))?;
            if !is_key_id(id) {
                return Err(KeysError::BadId(index));
            }
            let secret = decode_hex(hex)
                .filter(|s| (MIN_SECRET_BYTES..=MAX_SECRET_BYTES).contains(&s.len()))
                .ok_or_else(|| KeysError::BadSecret(id.to_owned()))?;
            if keys.insert(id.to_owned(), Secret(secret)).is_some() {
                return Err(KeysError::Duplicate(id.to_owned()));
            }
            if keys.len() > MAX_KEYS {
                return Err(KeysError::TooMany);
            }
        }
        if keys.is_empty() {
            return Err(KeysError::Empty);
        }
        Ok(Self(keys))
    }

    /// Whether `id` is configured.
    #[must_use]
    pub fn contains(&self, id: &str) -> bool {
        self.0.contains_key(id)
    }

    /// Checks `signature` (the header value, `v1=<hex>`) over the request in constant time.
    #[must_use]
    pub fn verify(&self, id: &str, signature: &str, request: &SignedParts<'_>) -> bool {
        let (Some(secret), Some(expected)) = (
            self.0.get(id),
            signature
                .strip_prefix(SIGNATURE_PREFIX)
                .filter(|hex| is_lower_hex(hex, 64))
                .and_then(decode_hex),
        ) else {
            return false;
        };
        let Ok(mut mac) = HmacSha256::new_from_slice(&secret.0) else {
            return false;
        };
        mac.update(&request.string_to_sign());
        // `verify_slice` compares in constant time.
        mac.verify_slice(&expected).is_ok()
    }
}

/// The signed fields of one request.
#[derive(Debug, Clone, Copy)]
pub struct SignedParts<'a> {
    /// HTTP method, e.g. `POST`.
    pub method: &'a str,
    /// Request path without the query string, as sent.
    pub path: &'a str,
    /// The `x-adaptive-timestamp` header value, as sent.
    pub timestamp: &'a str,
    /// The `x-adaptive-nonce` header value.
    pub nonce: &'a str,
    /// The raw body.
    pub body: &'a [u8],
}

impl SignedParts<'_> {
    /// `METHOD\nPATH\ntimestamp\nnonce\nsha256hex(body)\n`.
    #[must_use]
    pub fn string_to_sign(&self) -> Vec<u8> {
        let body_hash = lower_hex(&Sha256::digest(self.body));
        format!(
            "{}\n{}\n{}\n{}\n{}\n",
            self.method, self.path, self.timestamp, self.nonce, body_hash
        )
        .into_bytes()
    }
}

/// Computes the `x-adaptive-signature` header value for a request (what the host SDK does).
/// `secret` is the raw key bytes.
#[must_use]
pub fn sign(secret: &[u8], request: &SignedParts<'_>) -> String {
    let mut mac = match HmacSha256::new_from_slice(secret) {
        Ok(mac) => mac,
        // HMAC accepts keys of any length.
        Err(_) => return String::new(),
    };
    mac.update(&request.string_to_sign());
    format!(
        "{SIGNATURE_PREFIX}{}",
        lower_hex(&mac.finalize().into_bytes())
    )
}

/// `^[a-z0-9-]{1,32}$`
#[must_use]
pub fn is_key_id(id: &str) -> bool {
    (1..=32).contains(&id.len())
        && id
            .bytes()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
}

/// 32 lowercase hex characters.
#[must_use]
pub fn is_nonce(nonce: &str) -> bool {
    is_lower_hex(nonce, 32)
}

/// Parses a timestamp header: 1-15 ASCII digits (Unix milliseconds).
#[must_use]
pub fn parse_timestamp(text: &str) -> Option<u64> {
    if text.is_empty() || text.len() > 15 || !text.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    text.parse().ok()
}

fn is_lower_hex(text: &str, len: usize) -> bool {
    text.len() == len
        && text
            .bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}

fn lower_hex(bytes: &[u8]) -> String {
    const DIGITS: &[u8; 16] = b"0123456789abcdef";
    let mut out = String::with_capacity(bytes.len() * 2);
    for byte in bytes {
        out.push(char::from(DIGITS[usize::from(byte >> 4)]));
        out.push(char::from(DIGITS[usize::from(byte & 0xf)]));
    }
    out
}

/// Decodes upper- or lowercase hex.
fn decode_hex(text: &str) -> Option<Vec<u8>> {
    let (pairs, rest) = text.as_bytes().as_chunks::<2>();
    if !rest.is_empty() {
        return None;
    }
    let digit = |b: u8| char::from(b).to_digit(16);
    pairs
        .iter()
        .map(|[high, low]| u8::try_from(digit(*high)? * 16 + digit(*low)?).ok())
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    const SECRET_HEX: &str = "000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f";

    fn parts(body: &[u8]) -> SignedParts<'_> {
        SignedParts {
            method: "POST",
            path: "/v1/evaluate-guard",
            timestamp: "1764633600000",
            nonce: "0123456789abcdef0123456789abcdef",
            body,
        }
    }

    #[test]
    fn string_to_sign_is_five_newline_terminated_lines() {
        let text = String::from_utf8(parts(b"").string_to_sign()).unwrap();
        assert_eq!(
            text,
            "POST\n/v1/evaluate-guard\n1764633600000\n0123456789abcdef0123456789abcdef\n\
             e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855\n"
        );
    }

    #[test]
    fn signature_matches_an_independent_hmac() {
        // Computed independently with OpenSSL 3:
        // printf 'POST\n/v1/evaluate-guard\n1764633600000\n0123456789abcdef0123456789abcdef\n%s\n' \
        //   "$(printf '{"a":1}' | sha256sum | cut -d' ' -f1)" \
        //   | openssl dgst -sha256 -mac HMAC -macopt hexkey:<SECRET_HEX>
        let secret = decode_hex(SECRET_HEX).unwrap();
        assert_eq!(
            sign(&secret, &parts(br#"{"a":1}"#)),
            "v1=3b0921c87adf83ab4af3b356fa9e81a74a924466503d863e62b4d48b4af3a93b"
        );
    }

    #[test]
    fn verifies_and_rejects() {
        let keys = Keys::parse(&format!("k1:{SECRET_HEX}")).unwrap();
        let secret = decode_hex(SECRET_HEX).unwrap();
        let signature = sign(&secret, &parts(b"{}"));
        assert!(keys.verify("k1", &signature, &parts(b"{}")));
        assert!(!keys.verify("k1", &signature, &parts(b"{ }")));
        assert!(!keys.verify("k2", &signature, &parts(b"{}")));
        assert!(!keys.verify("k1", &signature.to_uppercase(), &parts(b"{}")));
        assert!(!keys.verify("k1", &signature.replace("v1=", "v2="), &parts(b"{}")));
        assert!(!keys.verify("k1", "v1=", &parts(b"{}")));
    }

    #[test]
    fn parses_keys_without_echoing_secrets() {
        assert!(Keys::parse(&format!("a:{SECRET_HEX}, b-2:{SECRET_HEX}")).is_ok());
        assert_eq!(Keys::parse("").unwrap_err(), KeysError::Empty);
        assert_eq!(Keys::parse("a").unwrap_err(), KeysError::Malformed(0));
        assert_eq!(
            Keys::parse(&format!("A:{SECRET_HEX}")).unwrap_err(),
            KeysError::BadId(0)
        );
        let short = "ab".repeat(31);
        let error = Keys::parse(&format!("a:{short}")).unwrap_err();
        assert_eq!(error, KeysError::BadSecret("a".into()));
        assert!(!error.to_string().contains(&short));
        assert_eq!(
            Keys::parse(&format!("a:{SECRET_HEX},a:{SECRET_HEX}")).unwrap_err(),
            KeysError::Duplicate("a".into())
        );
        let keys = Keys::parse(&format!("a:{SECRET_HEX}")).unwrap();
        assert!(!format!("{keys:?}").contains("0001"));
    }

    #[test]
    fn header_formats() {
        assert!(is_nonce("0123456789abcdef0123456789abcdef"));
        assert!(!is_nonce("0123456789ABCDEF0123456789abcdef"));
        assert!(!is_nonce("0123"));
        assert_eq!(parse_timestamp("1764633600000"), Some(1_764_633_600_000));
        assert_eq!(parse_timestamp("+1"), None);
        assert_eq!(parse_timestamp("1.5"), None);
        assert_eq!(parse_timestamp(""), None);
    }
}
