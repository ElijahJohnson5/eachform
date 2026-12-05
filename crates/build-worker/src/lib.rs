//! Disposable worker that compiles and validates untrusted feature source (P3-B, spec §3, §9,
//! §11; design and isolation flags: `docs/phase3/build-worker.md`).
//!
//! - [`source`]: source bundles, their path, limit and layout rules, and directory packing.
//! - [`template`]: the manifest template (`feature.json`) and the manifest it becomes.
//! - [`declared`]: declarative bundles (`manifest.json`, no logic), passed through (ADR-0017).
//! - [`sandbox`]: the isolation wrapper, one fresh locked-down Docker container per build.
//! - [`pipeline`]: validate → compile (in the container) → verify → acceptance tests → artifact
//!   files, descriptor and report.
//! - [`acceptance`]: the `tests/acceptance.json` fixture format and runner (runtime sandbox).
//! - [`evidence`]: the provider's behavioural suites from the lease, run on the artifact for
//!   release evidence (ADR-0026).
//! - [`report`]: the build report and artifact descriptor.
//! - [`control`]: the control-plane client and the lease loop (build-worker API).
//! - [`diag`]: bounded, sanitized diagnostics.
//!
//! The worker never holds signing keys or database credentials: it only sees the leased job
//! (source and contract) and talks to the control plane through the narrow build-worker API.

use eachform_protocol::PROTOCOL_VERSION;

pub mod acceptance;
pub mod control;
pub mod declared;
pub mod diag;
pub mod evidence;
pub mod ids;
pub mod pipeline;
pub mod report;
pub mod sandbox;
pub mod source;
pub mod template;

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
