//! Canonical wire types and verification for the adaptive protocol.
//!
//! Canonical JSON (RFC 8785) and `sha256:` digests come from [`canonical_json`] and
//! [`digest_json`].

mod canonical;

pub use canonical::{
    CanonicalizeError, DIGEST_PREFIX, Digest, canonical_json, digest_bytes, digest_json,
};

/// Protocol major version spoken by this crate.
pub const PROTOCOL_VERSION: u32 = 1;

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn protocol_major_version_is_one() {
        assert_eq!(PROTOCOL_VERSION, 1);
    }
}
