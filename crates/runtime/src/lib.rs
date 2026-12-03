//! Customer-adjacent sidecar: sandboxed guard evaluation, feature storage, snapshot sync.
//!
//! Phase 0 contains only the guard [`sandbox`] spike; see `docs/phase0/sandbox.md`.

use adaptive_protocol::PROTOCOL_VERSION;

pub mod sandbox;

/// Returns the protocol major version this crate supports.
#[must_use]
pub const fn supported_protocol_version() -> u32 {
    PROTOCOL_VERSION
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn supports_current_protocol() {
        assert_eq!(supported_protocol_version(), PROTOCOL_VERSION);
    }
}
