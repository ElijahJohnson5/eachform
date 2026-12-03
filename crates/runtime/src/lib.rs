//! Customer-adjacent sidecar: sandboxed guard evaluation, feature storage, snapshot sync.
//!
//! - [`sandbox`]: the guard sandbox (Phase 0; see `docs/phase0/sandbox.md`).
//! - [`installations`]: local installation config, contract and feature bundles (Phase 1).
//! - [`drafts`]: runtime-local drafts of the Phase 2 documents (feature storage, extended UI
//!   trees and slot resolutions) until they are canonical in `adaptive_protocol`.
//! - [`api`]: the private HTTP API the host SDK calls (Phase 1; running it: `infra/runtime/README.md`;
//!   wire shapes: `docs/plans/phase1-shared-contracts.md`).

use adaptive_protocol::PROTOCOL_VERSION;

pub mod api;
pub mod drafts;
pub mod installations;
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
