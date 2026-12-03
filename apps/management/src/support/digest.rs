use std::fmt::Write as _;

use serde::Serialize;
use sha2::{Digest as _, Sha256};

use crate::support::errors::RegistryError;

/// `sha256:` digest of raw bytes, as the protocol writes it.
pub fn of_bytes(bytes: &[u8]) -> String {
    adaptive_protocol::digest_bytes(bytes).as_str().to_owned()
}

/// RFC 8785 canonical bytes of a JSON value.
pub fn canonical<T: Serialize>(value: &T) -> laravel::Result<Vec<u8>> {
    adaptive_protocol::canonical_json(value).map_err(|error| RegistryError::invalid(error.to_string()))
}

/// `sha256:` digest of a value's canonical JSON (an object digest).
pub fn of_json<T: Serialize>(value: &T) -> laravel::Result<String> {
    Ok(of_bytes(&canonical(value)?))
}

/// Whether `text` is a well-formed `sha256:<64 lower-case hex>` digest.
pub fn is_digest(text: &str) -> bool {
    text.strip_prefix(adaptive_protocol::DIGEST_PREFIX)
        .is_some_and(|hex| hex.len() == 64 && hex.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f')))
}

pub fn require_digest(text: &str) -> laravel::Result<()> {
    if is_digest(text) {
        Ok(())
    } else {
        Err(RegistryError::invalid("Expected a sha256:<hex> digest."))
    }
}

/// Lower-case hex SHA-256, the form credential and lease token hashes are stored in.
pub fn secret_hash(secret: &str) -> String {
    Sha256::digest(secret.as_bytes())
        .iter()
        .fold(String::with_capacity(64), |mut out, byte| {
            let _ = write!(out, "{byte:02x}");
            out
        })
}

/// Compares two equal-length strings without an early exit on the first difference.
pub fn constant_time_eq(left: &str, right: &str) -> bool {
    left.len() == right.len() && left.bytes().zip(right.bytes()).fold(0_u8, |acc, (a, b)| acc | (a ^ b)) == 0
}
