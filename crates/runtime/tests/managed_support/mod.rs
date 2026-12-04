//! Shared helpers for the managed-mode tests: SLH-DSA keys and signed documents built with
//! `eachform_protocol::signature`, artifacts made from the fixture bundle, a fake control plane
//! (raw HTTP/1.1 over loopback, so tests can cut a body short or drop a connection), and a
//! managed runtime on a manual clock with its private API on an ephemeral port.
//!
//! Every test drives the syncer explicitly (`sync_once`, `ack`) and moves the clock by hand: no
//! sleeps decide an outcome.
#![allow(
    dead_code,
    unreachable_pub,
    clippy::expect_used,
    clippy::panic,
    clippy::unwrap_used,
    reason = "test helpers; each test binary uses a different subset"
)]

mod artifacts;
mod keys;
mod plane;
mod runtime;

#[allow(unused_imports, reason = "each test binary uses a different subset")]
pub use artifacts::*;
#[allow(unused_imports, reason = "each test binary uses a different subset")]
pub use keys::*;
#[allow(unused_imports, reason = "each test binary uses a different subset")]
pub use plane::*;
#[allow(unused_imports, reason = "each test binary uses a different subset")]
pub use runtime::*;

/// The app slug of the managed fixtures.
pub const APP: &str = "fieldservice";
/// The environment the runtime serves.
pub const ENV_ID: &str = "0193a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b";
/// Another environment.
pub const OTHER_ENV_ID: &str = "0193a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5c";
/// Its name (the contract's and the host context's `environment`).
pub const ENV_NAME: &str = "development";
/// Default lease of the test snapshots.
pub const LEASE: i64 = 3600;
/// The fixture's feature id.
pub const FEATURE: &str = "installation-compliance";
