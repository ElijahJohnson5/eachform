//! Signed-request authentication for the runtime's private API.
//!
//! The functions in the first half of this module **mirror `adaptive_protocol::signing`** from
//! P1-P (`wp/p1p-protocol`: `crates/protocol/src/signing.rs`, vectors in
//! `protocol/fixtures/signing/vectors.json`) with the same names, signatures and semantics. Once
//! that branch is merged, delete them and `use adaptive_protocol::signing::*` instead; [`Keys`]
//! and the server code only call the mirrored API.
//!
//! | Header                 | Value                                              |
//! | ---------------------- | -------------------------------------------------- |
//! | `x-adaptive-key-id`    | `^[a-z0-9-]{1,32}$`                                |
//! | `x-adaptive-timestamp` | Unix ms, canonical decimal, ≤ 2^53 − 1             |
//! | `x-adaptive-nonce`     | 32 lowercase hex characters                        |
//! | `x-adaptive-signature` | `v1=` + lowercase hex HMAC-SHA256                  |
//!
//! String to sign: `METHOD\nPATH\nTIMESTAMP\nNONCE\nBODY_SHA256_HEX\n`. The path is signed exactly
//! as sent (no decoding), RFC 3986 `pchar` plus `/`, at most 2048 bytes, and never carries a
//! query. Secrets come from `ADAPTIVE_RUNTIME_KEYS` (`id:hexsecret[,id:hexsecret]`, lowercase hex,
//! at least 32 bytes) and are never logged or displayed.

use std::collections::BTreeMap;
use std::fmt;

use adaptive_protocol::MAX_SAFE_INTEGER;
use hmac::{Hmac, KeyInit, Mac};
use sha2::{Digest as _, Sha256};

// ---------------------------------------------------------------------------
// Mirror of `adaptive_protocol::signing` (swap for the canonical module at merge)
// ---------------------------------------------------------------------------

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
/// Largest accepted distance between the request timestamp and the receiver's clock.
pub const MAX_CLOCK_SKEW_MS: u64 = 30_000;
/// Smallest accepted secret.
pub const MIN_SECRET_BYTES: usize = 32;
/// Environment variable holding the runtime's keys (`id:hexsecret[,id:hexsecret]`).
pub const RUNTIME_KEYS_ENV: &str = "ADAPTIVE_RUNTIME_KEYS";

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
    /// Key ID does not match `^[a-z0-9-]{1,32}$`.
    KeyId,
    /// Secret is shorter than [`MIN_SECRET_BYTES`].
    Secret,
    /// `ADAPTIVE_RUNTIME_KEYS` is malformed or lists a key ID twice.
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
#[must_use]
pub fn is_path(path: &str) -> bool {
    let bytes = path.as_bytes();
    if bytes.first() != Some(&b'/') || bytes.len() > MAX_PATH_BYTES {
        return false;
    }
    let mut rest = bytes;
    while let Some((&b, tail)) = rest.split_first() {
        if b == b'%' {
            match tail {
                [high, low, after @ ..] if high.is_ascii_hexdigit() && low.is_ascii_hexdigit() => {
                    rest = after;
                    continue;
                }
                _ => return false,
            }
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
        rest = tail;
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

/// Whether `nonce` is 32 lowercase hex characters.
#[must_use]
pub fn is_nonce(nonce: &str) -> bool {
    is_lower_hex(nonce, 32)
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
    if !is_nonce(nonce) {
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
/// constant time (`Mac::verify_slice`). A malformed header (wrong prefix, upper-case or
/// wrong-length hex) or a short secret is simply not valid.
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

/// Parses `ADAPTIVE_RUNTIME_KEYS`: `id:hexsecret[,id:hexsecret]` with no whitespace, key IDs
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

// ---------------------------------------------------------------------------
// Runtime side: the configured keys
// ---------------------------------------------------------------------------

/// The configured signing keys by key id. `Debug` lists the ids only.
#[derive(Clone, Default)]
pub struct Keys(BTreeMap<String, Vec<u8>>);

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
    /// Not set or empty.
    #[error("no signing keys configured (set {RUNTIME_KEYS_ENV}=id:hexsecret[,id:hexsecret])")]
    Empty,
    /// Malformed (see [`parse_runtime_keys`]).
    #[error(
        "{RUNTIME_KEYS_ENV} must be id:hexsecret[,id:hexsecret] with ids ^[a-z0-9-]{{1,32}}$ listed once and lowercase hex secrets of at least {MIN_SECRET_BYTES} bytes"
    )]
    Malformed,
}

impl Keys {
    /// Parses `ADAPTIVE_RUNTIME_KEYS` with [`parse_runtime_keys`].
    ///
    /// # Errors
    ///
    /// See [`KeysError`].
    pub fn parse(spec: &str) -> Result<Self, KeysError> {
        if spec.is_empty() {
            return Err(KeysError::Empty);
        }
        parse_runtime_keys(spec)
            .map(Self)
            .map_err(|_| KeysError::Malformed)
    }

    /// Whether `id` is configured.
    #[must_use]
    pub fn contains(&self, id: &str) -> bool {
        self.0.contains_key(id)
    }

    /// Checks `signature` (the header value) for key `id` over `signing_string`, in constant
    /// time. `false` for an unknown key.
    #[must_use]
    pub fn verify(&self, id: &str, signing_string: &str, signature: &str) -> bool {
        self.0
            .get(id)
            .is_some_and(|secret| verify(secret, signing_string, signature))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const K1: &str = "000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f";

    fn hex(text: &str) -> Vec<u8> {
        from_hex(text).unwrap()
    }

    /// Cases copied from P1-P's `protocol/fixtures/signing/vectors.json` (computed with Python's
    /// hmac, independently of both implementations). After the merge,
    /// `shared_vectors_when_present` asserts the whole file.
    #[test]
    fn matches_the_shared_vectors() {
        let body = hex(
            "7b2270726f746f636f6c223a312c22686f6f6b223a226a6f622e6265666f7265436f6d706c657465222c22686f6f6b56657273696f6e223a22312e302e30222c22636f6e74657874223a7b226170704964223a226170705f31222c22656e7669726f6e6d656e74223a22646576656c6f706d656e74222c2274656e616e744964223a2274656e616e742d61222c226163746f72223a7b226964223a227531222c22726f6c6573223a5b22746563686e696369616e225d7d2c2274726163654964223a223462663932663335373762333464613661336365393239643065306534373336227d2c22696e707574223a7b7d7d",
        );
        let hash = body_sha256_hex(&body);
        assert_eq!(
            hash,
            "6bccab0b15a62fce4b36fce1fa9a49eec115b2301ce35bbbc899532dffc56e42"
        );
        let input = signing_string(
            "POST",
            "/v1/evaluate-guard",
            "1796169600000",
            "8f3c2a1b9d4e5f60718293a4b5c6d7e8",
            &hash,
        )
        .unwrap();
        assert_eq!(
            sign(&hex(K1), &input).unwrap(),
            "v1=a189ed93cb38944f922c31b72a27697ce5ddf0ab090d4c3fde5ddf127d50a080"
        );
        let rotated = hex(&"aa".repeat(100));
        let input = signing_string(
            "POST",
            "/v1/evaluate-guard",
            "9007199254740991",
            "8f3c2a1b9d4e5f60718293a4b5c6d7e8",
            &hash,
        )
        .unwrap();
        assert_eq!(
            sign(&rotated, &input).unwrap(),
            "v1=dcc9924ccad6e54ba54ec8f57bfb65ab68907b408cec79a9f161f5e081e12a94"
        );
        let input = signing_string(
            "GET",
            "/v1/a%2Fb/c:d@e",
            "1796169600000",
            "8f3c2a1b9d4e5f60718293a4b5c6d7e8",
            &body_sha256_hex(b""),
        )
        .unwrap();
        assert_eq!(
            sign(&hex(K1), &input).unwrap(),
            "v1=491b0e6188cff70639fc2e3898cdd347f7c8cb86dee46c93eee5ff132dc687a7"
        );
    }

    /// The independent OpenSSL vector from before the shared vectors existed.
    #[test]
    fn matches_an_openssl_vector() {
        // printf 'POST\n/v1/evaluate-guard\n1764633600000\n0123456789abcdef0123456789abcdef\n%s\n' \
        //   "$(printf '{"a":1}' | sha256sum | cut -d' ' -f1)" \
        //   | openssl dgst -sha256 -mac HMAC -macopt hexkey:<K1>
        let input = signing_string(
            "POST",
            "/v1/evaluate-guard",
            "1764633600000",
            "0123456789abcdef0123456789abcdef",
            &body_sha256_hex(br#"{"a":1}"#),
        )
        .unwrap();
        assert_eq!(
            sign(&hex(K1), &input).unwrap(),
            "v1=3b0921c87adf83ab4af3b356fa9e81a74a924466503d863e62b4d48b4af3a93b"
        );
    }

    #[test]
    fn rejects_inputs_that_could_smuggle_fields() {
        let hash = body_sha256_hex(b"");
        let nonce = "0".repeat(32);
        let check = |method: &str, path: &str, ts: &str, nonce: &str| {
            signing_string(method, path, ts, nonce, &hash).err()
        };
        assert_eq!(
            check("post", "/v1/x", "1", &nonce),
            Some(SigningError::Method)
        );
        assert_eq!(
            check("POST", "/v1/x?a=1", "1", &nonce),
            Some(SigningError::Path)
        );
        assert_eq!(
            check("POST", "/v1/x\n", "1", &nonce),
            Some(SigningError::Path)
        );
        assert_eq!(check("POST", "v1/x", "1", &nonce), Some(SigningError::Path));
        assert_eq!(
            check("POST", "/v1/%zz", "1", &nonce),
            Some(SigningError::Path)
        );
        assert_eq!(
            check("POST", "/v1/x", "01", &nonce),
            Some(SigningError::Timestamp)
        );
        assert_eq!(
            check("POST", "/v1/x", "+1", &nonce),
            Some(SigningError::Timestamp)
        );
        assert_eq!(
            check("POST", "/v1/x", "9007199254740992", &nonce),
            Some(SigningError::Timestamp)
        );
        assert_eq!(
            check("POST", "/v1/x", "1", "ABC"),
            Some(SigningError::Nonce)
        );
        assert!(is_timestamp_fresh(30_000, 0));
        assert!(!is_timestamp_fresh(30_001, 0));
    }

    #[test]
    fn verifies_and_rejects() {
        let keys = Keys::parse(&format!("k1:{K1}")).unwrap();
        let input = signing_string(
            "POST",
            "/v1/x",
            "1",
            &"a".repeat(32),
            &body_sha256_hex(b"{}"),
        )
        .unwrap();
        let signature = sign(&hex(K1), &input).unwrap();
        assert!(keys.verify("k1", &input, &signature));
        assert!(!keys.verify("k2", &input, &signature));
        assert!(!keys.verify("k1", &input, &signature.to_uppercase()));
        assert!(!keys.verify("k1", &input, &signature.replace("v1=", "v2=")));
        assert!(!keys.verify("k1", &input, "v1="));
    }

    #[test]
    fn parses_keys_without_echoing_secrets() {
        assert!(Keys::parse(&format!("a:{K1},b-2:{}", "ab".repeat(100))).is_ok());
        assert_eq!(Keys::parse("").unwrap_err(), KeysError::Empty);
        for bad in [
            "a".to_owned(),
            format!("A:{K1}"),
            format!("a:{}", K1.to_uppercase()),
            format!("a:{K1}, b:{K1}"),
            format!("a:{K1},a:{K1}"),
            format!("a:{}", "ab".repeat(31)),
        ] {
            let error = Keys::parse(&bad).unwrap_err();
            assert_eq!(error, KeysError::Malformed, "{bad}");
            assert!(!error.to_string().contains("0001"));
        }
        let keys = Keys::parse(&format!("a:{K1}")).unwrap();
        assert!(!format!("{keys:?}").contains("0001"));
    }

    /// Runs the whole shared vector file once it is on this branch (P1-P merge), or the copy
    /// `ADAPTIVE_PROTOCOL_FIXTURES` points at.
    #[test]
    fn shared_vectors_when_present() {
        let fixtures = std::env::var_os("ADAPTIVE_PROTOCOL_FIXTURES").map_or_else(
            || std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../../protocol/fixtures"),
            std::path::PathBuf::from,
        );
        let path = fixtures.join("signing/vectors.json");
        let Ok(bytes) = std::fs::read(&path) else {
            return;
        };
        let vectors: serde_json::Value = serde_json::from_slice(&bytes).unwrap();
        let secrets = &vectors["secrets"];
        for case in vectors["sign"].as_array().unwrap() {
            let s = |key: &str| case[key].as_str().unwrap();
            let secret = hex(secrets[s("keyId")].as_str().unwrap());
            let body = hex(s("bodyHex"));
            assert_eq!(body_sha256_hex(&body), s("bodySha256"), "{}", s("name"));
            let input = signing_string(
                s("method"),
                s("path"),
                s("timestamp"),
                s("nonce"),
                s("bodySha256"),
            )
            .unwrap();
            assert_eq!(input, s("signingString"), "{}", s("name"));
            assert_eq!(
                sign(&secret, &input).unwrap(),
                s("signature"),
                "{}",
                s("name")
            );
        }
        for case in vectors["invalidInputs"].as_array().unwrap() {
            let s = |key: &str| case[key].as_str().unwrap();
            let error = signing_string(
                s("method"),
                s("path"),
                s("timestamp"),
                s("nonce"),
                s("bodySha256"),
            )
            .err()
            .map(SigningError::field);
            assert_eq!(error, case["error"].as_str(), "{}", s("name"));
        }
        for case in vectors["timestamps"].as_array().unwrap() {
            let fresh = parse_timestamp(case["timestamp"].as_str().unwrap())
                .is_ok_and(|ts| is_timestamp_fresh(ts, case["now"].as_u64().unwrap()));
            assert_eq!(fresh, case["fresh"].as_bool().unwrap(), "{case}");
        }
        for case in vectors["runtimeKeys"].as_array().unwrap() {
            let parsed = parse_runtime_keys(case["value"].as_str().unwrap()).ok();
            let expected = case["keys"].as_object().map(|keys| {
                keys.iter()
                    .map(|(id, secret)| (id.clone(), hex(secret.as_str().unwrap())))
                    .collect::<BTreeMap<_, _>>()
            });
            assert_eq!(parsed, expected, "{}", case["name"]);
        }
    }
}
