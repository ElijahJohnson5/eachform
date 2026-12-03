//! RFC 8785 JSON Canonicalization Scheme (JCS) and `sha256:` digests.
//!
//! Canonicalization is delegated to `serde_json_canonicalizer`, which sorts object members by
//! their UTF-16 code units and formats every number through `ryu-js` (ECMAScript
//! `Number.prototype.toString`), as RFC 8785 requires. Integers are therefore emitted via their
//! IEEE 754 double value, exactly like JavaScript; protocol schemas cap integers at 2^53 - 1 so no
//! precision is lost.

use std::fmt::{self, Write as _};

use serde::Serialize;
use sha2::{Digest as _, Sha256};

/// Prefix of every digest string.
pub const DIGEST_PREFIX: &str = "sha256:";

/// A `sha256:<64 lower-case hex>` content digest.
#[derive(Debug, Clone, PartialEq, Eq, Hash, PartialOrd, Ord)]
pub struct Digest(String);

impl Digest {
    /// The digest string, e.g. `sha256:9f86…`.
    #[must_use]
    pub fn as_str(&self) -> &str {
        &self.0
    }
}

impl fmt::Display for Digest {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.0)
    }
}

/// Error from canonicalizing a value that is not representable as I-JSON.
#[derive(Debug)]
pub struct CanonicalizeError(serde_json::Error);

impl fmt::Display for CanonicalizeError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "cannot canonicalize: {}", self.0)
    }
}

impl std::error::Error for CanonicalizeError {
    fn source(&self) -> Option<&(dyn std::error::Error + 'static)> {
        Some(&self.0)
    }
}

/// RFC 8785 canonical UTF-8 bytes of `value`.
///
/// # Errors
///
/// Fails if `value` does not serialize to JSON (non-string map keys, non-finite floats, or a
/// failing `Serialize` impl).
pub fn canonical_json<T: Serialize>(value: &T) -> Result<Vec<u8>, CanonicalizeError> {
    serde_json_canonicalizer::to_vec(value).map_err(CanonicalizeError)
}

/// `sha256:` digest of raw bytes (for non-JSON artifacts such as compiled modules).
#[must_use]
pub fn digest_bytes(bytes: &[u8]) -> Digest {
    let hash = Sha256::digest(bytes);
    let mut out = String::with_capacity(DIGEST_PREFIX.len() + 64);
    out.push_str(DIGEST_PREFIX);
    for byte in hash.iter() {
        // Writing to a String cannot fail.
        let _ = write!(out, "{byte:02x}");
    }
    Digest(out)
}

/// `sha256:` digest of the RFC 8785 canonical form of `value`.
///
/// # Errors
///
/// See [`canonical_json`].
pub fn digest_json<T: Serialize>(value: &T) -> Result<Digest, CanonicalizeError> {
    canonical_json(value).map(|bytes| digest_bytes(&bytes))
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;

    #[test]
    fn digest_of_empty_input_is_the_sha256_of_nothing() {
        assert_eq!(
            digest_bytes(b"").as_str(),
            "sha256:e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"
        );
    }

    #[test]
    fn sorts_members_and_drops_whitespace() {
        let bytes = canonical_json(&json!({"b": [1, 2.50], "a": {"d": null, "c": "x"}})).unwrap();
        assert_eq!(bytes, br#"{"a":{"c":"x","d":null},"b":[1,2.5]}"#);
    }

    #[test]
    fn large_integers_are_formatted_like_ecmascript() {
        // 2^53 + 1 is not representable as a double; JavaScript prints 9007199254740992.
        let bytes = canonical_json(&json!(9_007_199_254_740_993_u64)).unwrap();
        assert_eq!(bytes, b"9007199254740992");
    }
}
