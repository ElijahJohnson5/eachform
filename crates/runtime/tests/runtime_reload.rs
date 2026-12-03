//! Configuration reloads (H4b): the watchdog (WP-P1R finding 8).
#![allow(
    clippy::expect_used,
    clippy::panic,
    clippy::unwrap_used,
    reason = "integration tests; clippy.toml's allow-*-in-tests only covers #[test] fns"
)]

mod support;

use std::time::Duration;

use serde_json::Value;
use support::{Fixture, GENERATION, Server, denied_input, envelope, send};

const EVALUATE: &str = "/v1/evaluate-guard";

async fn health(server: &Server) -> Value {
    send(server.addr, "GET", "/v1/health", &[], b"")
        .await
        .json()
}

/// A reload that does not finish within its watchdog makes the state unknown at once (instead
/// of reporting the old generation as known while it hangs), and its late result is discarded.
#[tokio::test(flavor = "multi_thread")]
async fn a_reload_that_overruns_its_watchdog_makes_the_state_unknown() {
    let server = Server::start(Fixture::new()).await;
    // A zero watchdog: the load (file reads, schema compiles) cannot finish before it fires.
    let error = server
        .runtime
        .reload_with_timeout(Duration::ZERO)
        .await
        .unwrap_err();
    assert!(error.to_string().contains("did not finish"), "{error}");
    assert_eq!(health(&server).await["installationState"], "unknown");
    let guard = envelope("tenant-a", &denied_input());
    assert_eq!(server.post(EVALUATE, &guard).await.status, 503);

    // The abandoned load completes in the background; it must not bring the state back.
    tokio::time::sleep(Duration::from_secs(2)).await;
    assert_eq!(health(&server).await["installationState"], "unknown");

    assert_eq!(
        server
            .runtime
            .reload_with_timeout(Duration::from_secs(30))
            .await,
        Ok(GENERATION)
    );
    assert_eq!(health(&server).await["generation"], GENERATION);
    assert_eq!(server.post_ok(EVALUATE, &guard).await["outcome"], "denied");
    server.stop().await;
}
