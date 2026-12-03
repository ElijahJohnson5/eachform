//! Configuration reloads (H4b): the watchdog (WP-P1R finding 8) and generations that only move
//! forward (WP-P1R finding 13, spec §10).
#![allow(
    clippy::expect_used,
    clippy::panic,
    clippy::unwrap_used,
    reason = "integration tests; clippy.toml's allow-*-in-tests only covers #[test] fns"
)]

mod support;

use std::time::Duration;

use serde_json::{Value, json};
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

/// Generations only move forward: a lower generation is refused, and so is different content
/// under a generation already activated. The active state is kept in both cases; reformatting
/// alone is not a change.
#[tokio::test(flavor = "multi_thread")]
async fn generations_only_move_forward() {
    let server = Server::start(Fixture::new()).await;
    let tenant_c = envelope("tenant-c", &denied_input());

    // Same content, reformatted: accepted.
    server.fixture.edit_json("adaptive.local.json", |_| {});
    assert_eq!(server.reload().await, Ok(GENERATION));

    // A lower generation: refused, generation 7 stays active.
    server
        .fixture
        .edit_json("adaptive.local.json", |c| c["generation"] = json!(6));
    let error = server.reload().await.unwrap_err();
    assert!(error.contains("lower than generation 7"), "{error}");
    let status = health(&server).await;
    assert_eq!(status["installationState"], "known");
    assert_eq!(status["generation"], GENERATION);

    // Different content under generation 7 (tenant C uninstalled): refused, still installed.
    server.fixture.edit_json("adaptive.local.json", |c| {
        c["generation"] = json!(7);
        c["installations"].as_array_mut().unwrap().pop();
    });
    let error = server.reload().await.unwrap_err();
    assert!(error.contains("different content"), "{error}");
    assert_eq!(
        server.post_ok(EVALUATE, &tenant_c).await["outcome"],
        "denied"
    );

    // The same change under a new generation: accepted.
    server
        .fixture
        .edit_json("adaptive.local.json", |c| c["generation"] = json!(8));
    assert_eq!(server.reload().await, Ok(8));
    assert_eq!(
        server.post_ok(EVALUATE, &tenant_c).await["outcome"],
        "allowed"
    );

    // A failed reload makes the state unknown; going back to generation 7 from there is still
    // a rollback and is refused, so the state stays unknown.
    server.fixture.edit_json("adaptive.local.json", |c| {
        c["generation"] = json!(9);
        c["contract"] = json!("missing.json");
    });
    assert!(server.reload().await.is_err());
    assert_eq!(health(&server).await["installationState"], "unknown");
    server.fixture.edit_json("adaptive.local.json", |c| {
        c["generation"] = json!(7);
        c["contract"] = json!("contract.json");
    });
    let error = server.reload().await.unwrap_err();
    assert!(error.contains("lower than generation 8"), "{error}");
    assert_eq!(health(&server).await["installationState"], "unknown");
    server
        .fixture
        .edit_json("adaptive.local.json", |c| c["generation"] = json!(9));
    assert_eq!(server.reload().await, Ok(9));
    server.stop().await;
}
