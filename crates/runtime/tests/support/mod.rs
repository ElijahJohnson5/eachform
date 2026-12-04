//! Shared helpers for the runtime API tests: a temporary copy of the fixture installation, a
//! server on an ephemeral port, and a minimal signed HTTP/1.1 client.
//!
//! The fixture bundle lives in `tests/fixtures/local/`. Its manifest carries placeholder digests:
//! [`Fixture::new`] copies the compiled reference guard (`mise run guests:build`) into the bundle
//! and rewrites every digest, because guard builds are not bit-for-bit reproducible.
#![allow(
    dead_code,
    unreachable_pub,
    clippy::expect_used,
    clippy::panic,
    clippy::unwrap_used,
    reason = "test helpers; each test binary uses a different subset"
)]

mod client;
mod fixture;
mod requests;
mod server;

#[allow(unused_imports, reason = "each test binary uses a different subset")]
pub use client::*;
#[allow(unused_imports, reason = "each test binary uses a different subset")]
pub use fixture::*;
#[allow(unused_imports, reason = "each test binary uses a different subset")]
pub use requests::*;
#[allow(unused_imports, reason = "each test binary uses a different subset")]
pub use server::*;

use std::path::PathBuf;
use std::time::Duration;

use eachform_runtime::api::Keys;
use eachform_runtime::sandbox::{CompileBudget, EngineConfig};

/// Key id the tests sign with.
pub const KEY_ID: &str = "test-key";
/// Its secret (32 bytes of 0x42).
pub const SECRET: [u8; 32] = [0x42; 32];
/// The fixture's app id (same as the shared protocol fixtures).
pub const APP_ID: &str = "app_01JDQ7Z8V4K2M9N3P5R7T9W1XY";
/// The fixture's generation.
pub const GENERATION: u64 = 7;
/// Trace id used in hand-built requests.
pub const TRACE_ID: &str = "4bf92f3577b34da6a3ce929d0e0e4736";
/// Bundle directory of the fixture feature, relative to the config directory.
pub const BUNDLE: &str = "features/installation-compliance";

/// `EACHFORM_RUNTIME_KEYS` value for [`KEY_ID`]/[`SECRET`].
#[must_use]
pub fn keys_spec() -> String {
    format!("{KEY_ID}:{}", "42".repeat(32))
}

/// The configured keys.
#[must_use]
pub fn keys() -> Keys {
    Keys::parse(&keys_spec()).unwrap()
}

/// Repository root.
#[must_use]
pub fn repo_root() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../..")
}

/// A shared protocol fixture's bytes (`protocol/fixtures/<path>`).
#[must_use]
pub fn protocol_fixture(path: &str) -> Vec<u8> {
    let path = repo_root().join("protocol/fixtures").join(path);
    std::fs::read(&path).unwrap_or_else(|e| panic!("{}: {e}", path.display()))
}

/// The compiled reference guard.
#[must_use]
pub fn reference_guard() -> Vec<u8> {
    let dir = std::env::var_os("EACHFORM_GUEST_WASM_DIR")
        .map_or_else(|| repo_root().join("target/guests"), PathBuf::from);
    let path = dir.join("before-complete.wasm");
    std::fs::read(&path).unwrap_or_else(|e| {
        panic!(
            "missing {} ({e}); run `mise run guests:build` first",
            path.display()
        )
    })
}

/// Compile-probe wall clock for tests: a backstop a saturated machine cannot reach (the 30 s
/// default was, compiling the 2.4 MB reference guard at load 100). The CPU budget still bounds
/// every compile; tests about the wall budget set their own.
pub const TEST_COMPILE_WALL: Duration = Duration::from_secs(300);

/// Production engine settings with [`TEST_COMPILE_WALL`].
pub fn engine_config() -> EngineConfig {
    EngineConfig {
        compile: CompileBudget {
            wall_time: TEST_COMPILE_WALL,
            ..CompileBudget::default()
        },
        ..EngineConfig::default()
    }
}
