//! Canonical wire types and verification for the adaptive protocol.
//!
//! Placeholder until WP-C generates types from `/protocol/schemas`.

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
