//! WP-P1R boundary review: tenant isolation, cross-tenant fairness and configuration loading.
//! See `docs/phase1/boundary-review.md`.
//!
//! Enabled tests pin properties that held. `#[ignore]`d tests assert the property the review
//! expected and fail today; each names its finding (`WP-P1R finding N`). Run them with
//! `cargo nextest run -p eachform-runtime --test review_boundary_tenancy --run-ignored only`.
#![allow(
    clippy::expect_used,
    clippy::panic,
    clippy::unwrap_used,
    reason = "integration tests; clippy.toml's allow-*-in-tests only covers #[test] fns"
)]

mod support;
mod timing;

use std::net::SocketAddr;
use std::path::PathBuf;
use std::time::Duration;

use eachform_runtime::api::{self, ApiOptions, Runtime};
use eachform_runtime::sandbox::{EngineConfig, Limits, SandboxEngine};
use serde_json::{Value, json};
use support::{
    BUNDLE, Fixture, Server, Signing, denied_input, envelope, keys, repo_root, send, sign_headers,
    slot_request, test_options,
};
use timing::NOT_HUNG;

const EVALUATE: &str = "/v1/evaluate-guard";
const RESOLVE: &str = "/v1/resolve-slot";

/// Installations are looked up by the exact tenant id from the signed context: near-miss
/// spellings of an installed tenant get nothing, and the slot context (browser-controlled, passed
/// through by the host) cannot name a tenant or smuggle extra members into resource inputs.
#[tokio::test(flavor = "multi_thread")]
async fn only_the_exact_signed_tenant_id_selects_installations() {
    let server = Server::start(Fixture::new()).await;
    let resolution = server
        .post_ok(
            RESOLVE,
            &slot_request("tenant-a", &json!({ "jobId": "job_1" })),
        )
        .await;
    assert_eq!(resolution["panels"].as_array().unwrap().len(), 1);

    for near_miss in [
        "Tenant-A",
        "TENANT-A",
        "tenant-a.",
        "tenant-a_",
        "tenant",
        "tenant-",
    ] {
        let resolution = server
            .post_ok(
                RESOLVE,
                &slot_request(near_miss, &json!({ "jobId": "job_1" })),
            )
            .await;
        assert_eq!(resolution["panels"], json!([]), "{near_miss}");
    }

    for spoof in [
        json!({ "jobId": "job_1", "tenantId": "tenant-a" }),
        json!({ "jobId": { "tenantId": "tenant-a" } }),
        json!({ "jobId": ["job_1", "job_2"] }),
        json!({ "jobId": 1 }),
        json!({ "jobId": "x".repeat(129) }),
    ] {
        let reply = server
            .post(RESOLVE, &slot_request("tenant-b", &spoof))
            .await;
        assert_eq!(reply.status, 400, "{spoof}: {}", reply.text());
        assert_eq!(reply.json(), json!({ "error": "invalid_slot_context" }));
        let reply = server
            .post(RESOLVE, &slot_request("tenant-a", &spoof))
            .await;
        assert_eq!(reply.status, 400, "{spoof}: {}", reply.text());
    }
    server.stop().await;
}

fn hostile_guard() -> Vec<u8> {
    let dir = std::env::var_os("EACHFORM_GUEST_WASM_DIR")
        .map_or_else(|| repo_root().join("target/guests"), PathBuf::from);
    std::fs::read(dir.join("hostile.wasm")).expect("run `mise run guests:build` first")
}

/// A runtime on an ephemeral port with an explicit engine configuration.
async fn start(fixture: &Fixture, engine: EngineConfig, options: ApiOptions) -> SocketAddr {
    let config = fixture.config_path();
    let runtime = tokio::task::spawn_blocking(move || {
        Runtime::start(
            &config,
            keys(),
            SandboxEngine::new(engine).unwrap(),
            options,
        )
    })
    .await
    .unwrap()
    .unwrap_or_else(|e| panic!("fixture refused: {e}"));
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    tokio::spawn(api::serve(runtime, listener, std::future::pending()));
    addr
}

/// WP-P1R finding 3. The API takes one of `max_inflight_evaluations` (64) global permits
/// *before* the sandbox's per-tenant fair admission (security review finding 4) sees the job,
/// and holds it while the job waits in that tenant's own queue. One tenant whose guard is slow
/// (or whose users simply send many guarded requests) therefore holds every permit, and every
/// other tenant's guard, even one with no guard installed at all, ends `unavailable`/`timeout`
/// ("no evaluation slot within the hook budget"). The per-tenant cap of the sandbox never gets a
/// chance to apply. Fixed in H4b: per-tenant admission before the global permit (`api::admission`).
#[tokio::test(flavor = "multi_thread")]
async fn one_tenant_cannot_starve_other_tenants_guards() {
    let fixture = Fixture::new();
    // Tenant A runs a slow guard: the hostile test guest in `loop` mode, stopped by its deadline.
    fixture.write(
        &format!("{BUNDLE}/hooks/before-complete.wasm"),
        &hostile_guard(),
    );
    fixture.refresh_digests();
    fixture.edit_json("contract.json", |contract| {
        contract["schemas"]["JobBeforeCompleteInput"] = json!({ "type": "object" });
    });
    let engine = EngineConfig {
        // The sandbox would admit at most one of tenant A's jobs at a time.
        max_concurrent_per_tenant: Some(1),
        ..support::engine_config()
    };
    let options = ApiOptions {
        max_inflight_evaluations: 2,
        limits: Limits {
            fuel: None,
            timeout: Duration::from_millis(600),
            total_timeout: Duration::from_millis(800),
            ..Limits::default()
        },
        contract_deadlines: false,
        ..test_options()
    };
    let addr = start(&fixture, engine, options).await;

    let slow = envelope("tenant-a", &json!({ "mode": "loop" }));
    let flood: Vec<_> = (0..6)
        .map(|_| {
            let body = slow.clone();
            tokio::spawn(async move {
                send(
                    addr,
                    "POST",
                    EVALUATE,
                    &sign_headers(&Signing::now(EVALUATE, &body)),
                    &body,
                )
                .await
            })
        })
        .collect();
    tokio::time::sleep(Duration::from_millis(100)).await;

    // Tenant B has nothing installed: a known empty install set is `allowed`.
    let body = envelope("tenant-b", &denied_input());
    let reply = send(
        addr,
        "POST",
        EVALUATE,
        &sign_headers(&Signing::now(EVALUATE, &body)),
        &body,
    )
    .await;
    for request in flood {
        let _ = request.await;
    }
    assert_eq!(reply.status, 200);
    let outcome: Value = reply.json();
    assert_eq!(
        outcome["outcome"], "allowed",
        "tenant B was starved by tenant A: {outcome}"
    );
}

/// WP-P1R finding 8. Configuration files are opened before their type is checked
/// (`read_capped`: `File::open`, then `metadata().is_file()`). A FIFO in place of a bundle file
/// blocks `open` forever, so a reload never returns: the runtime keeps serving the previous
/// generation without reporting a failure, and (in the binary) every later SIGHUP queues behind
/// the stuck one. The same open-after-canonicalize sequence is also the symlink TOCTOU window.
/// Fixed in H4b: files are opened with `O_NOFOLLOW | O_NONBLOCK` and checked on the descriptor
/// (`installations::read_file`), and the binary's reloads run under a watchdog.
#[cfg(unix)]
#[tokio::test(flavor = "multi_thread")]
async fn a_special_file_in_the_config_tree_fails_the_reload_promptly() {
    let server = Server::start(Fixture::new()).await;
    let fifo = server
        .fixture
        .root()
        .join(BUNDLE)
        .join("ui/inspection-panel.json");
    std::fs::remove_file(&fifo).unwrap();
    let made = std::process::Command::new("mkfifo")
        .arg(&fifo)
        .status()
        .unwrap();
    assert!(made.success());

    // Before H4b the reload blocked forever, so any finite bound tells the two apart; NOT_HUNG
    // rather than a few seconds, so that a reload on a saturated machine cannot fail it.
    let reload = tokio::time::timeout(NOT_HUNG, server.reload()).await;
    // While stuck, health still reports the old generation as known: nothing signals the hang.
    let health = send(server.addr, "GET", "/v1/health", &[], b"")
        .await
        .json();
    if reload.is_err() {
        // Unblock the stuck reader so the test process can exit, then report.
        drop(std::fs::OpenOptions::new().write(true).open(&fifo));
    }
    assert!(
        reload.is_ok(),
        "reload still blocked after {NOT_HUNG:?}; health meanwhile reports {health}"
    );
    server.stop().await;
}
