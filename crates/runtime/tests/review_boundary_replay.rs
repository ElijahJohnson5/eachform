//! WP-P1R boundary review: replay protection (nonce cache sizing, eviction, restart, replicas,
//! window boundary). See `docs/phase1/boundary-review.md`.
//!
//! Enabled tests pin properties that held. `#[ignore]`d tests assert the property the review
//! expected and fail today; each names its finding (`WP-P1R finding N`). Run them with
//! `cargo nextest run -p eachform-runtime --test review_boundary_replay --run-ignored only`.
#![allow(
    clippy::expect_used,
    clippy::panic,
    clippy::unwrap_used,
    reason = "integration tests; clippy.toml's allow-*-in-tests only covers #[test] fns"
)]

mod support;

use eachform_protocol::signing::{MAX_CLOCK_SKEW_MS, is_timestamp_fresh};
use eachform_runtime::api::replay::{NONCE_RETENTION_MS, NonceCheck, ReplayCache};
use serde_json::json;
use support::{
    ApiOptionsExt, Fixture, KEY_ID, Server, Signing, denied_input, envelope, send, sign_headers,
    slot_request,
};

const EVALUATE: &str = "/v1/evaluate-guard";
const RESOLVE: &str = "/v1/resolve-slot";

/// Requests that fail authentication never occupy the cache, so unauthenticated peers cannot
/// fill it (they can only cost a body read and a hash each).
#[tokio::test(flavor = "multi_thread")]
async fn unauthenticated_traffic_cannot_fill_the_replay_cache() {
    let server = Server::start_with(Fixture::new(), ApiOptionsExt::with_replay_capacity(4)).await;
    let body = envelope("tenant-a", &denied_input());
    for _ in 0..32 {
        let mut signing = Signing::now(EVALUATE, &body);
        signing.secret = vec![0x01; 32];
        let reply = send(
            server.addr,
            "POST",
            EVALUATE,
            &sign_headers(&signing),
            &body,
        )
        .await;
        assert_eq!(reply.status, 401);
    }
    let outcome = server.post_ok(EVALUATE, &body).await;
    assert_eq!(outcome["outcome"], "denied");
    server.stop().await;
}

/// WP-P1R finding 5. The nonce cache is one global, fixed-size set (100k by default, about 1,700
/// signed requests per second sustained) that answers 503 to *every* caller once full. Signed
/// traffic on behalf of one tenant (e.g. any signed-in user of tenant B hammering the host's
/// same-origin slot route, which signs one runtime request per browser request) therefore turns
/// tenant A's guards into `unavailable` for up to 60 s. Fail-closed is right; the shared blast
/// radius is not. Fixed in H4b: the cache is partitioned by key id and tenant (`api::replay`), so
/// `replay_capacity` (8 here) bounds each tenant's partition, not every tenant's together.
#[tokio::test(flavor = "multi_thread")]
async fn one_tenants_traffic_cannot_exhaust_replay_protection_for_others() {
    let server = Server::start_with(Fixture::new(), ApiOptionsExt::with_replay_capacity(8)).await;
    // Tenant B's users load the job page eight times (production: ~100k within 60 s).
    let slot = slot_request("tenant-b", &json!({ "jobId": "job_123" }));
    for _ in 0..8 {
        assert_eq!(server.post(RESOLVE, &slot).await.status, 200);
    }
    // Tenant A completes a job: its guard must still be evaluated.
    let reply = server
        .post(EVALUATE, &envelope("tenant-a", &denied_input()))
        .await;
    assert_eq!(
        reply.status,
        200,
        "tenant A was refused because tenant B's traffic filled the shared nonce cache: {}",
        reply.text()
    );
    server.stop().await;
}

/// WP-P1R finding 6. Nonces live only in process memory. A captured request (method, path,
/// headers, body) is accepted again by a second replica that shares the key, or by the same
/// runtime after a restart, as long as its timestamp is within ±30 s. Today every signed route
/// is pure, so a replay only recomputes an answer the attacker already saw; it becomes a real
/// integrity problem for the planned `write-record` route (spec §8). Fixed in H4b for restarts:
/// a runtime refuses timestamps from before it started. Replicas sharing a key remain exposed by
/// design (each has its own cache); `infra/runtime/README.md` recommends a key id per replica.
#[tokio::test(flavor = "multi_thread")]
async fn a_captured_request_is_not_accepted_by_a_second_runtime_instance() {
    let first = Server::start(Fixture::new()).await;
    let body = envelope("tenant-a", &denied_input());
    let headers = sign_headers(&Signing::now(EVALUATE, &body));
    let original = send(first.addr, "POST", EVALUATE, &headers, &body).await;
    assert_eq!(original.status, 200);
    // The same runtime rejects the replay ...
    let replay = send(first.addr, "POST", EVALUATE, &headers, &body).await;
    assert_eq!(replay.status, 401);
    first.stop().await;

    // ... but a restarted runtime (or a replica with the same key) has an empty cache.
    let second = Server::start(Fixture::new()).await;
    let replay = send(second.addr, "POST", EVALUATE, &headers, &body).await;
    assert_eq!(
        replay.status,
        401,
        "the replay was accepted by a fresh runtime instance: {}",
        replay.text()
    );
    second.stop().await;
}

/// The retention covers the whole acceptance window for any first-seen time strictly inside it.
#[test]
fn a_replay_inside_the_window_is_rejected() {
    let first_seen = 1_000_000_000_u64;
    let timestamp = first_seen + MAX_CLOCK_SKEW_MS - 1;
    let mut cache = ReplayCache::new(16);
    assert!(is_timestamp_fresh(timestamp, first_seen));
    assert_eq!(
        cache.check_and_insert(KEY_ID, "n1", first_seen + NONCE_RETENTION_MS, first_seen),
        NonceCheck::Fresh
    );
    for now in [
        first_seen + 1,
        first_seen + NONCE_RETENTION_MS - 2,
        first_seen + NONCE_RETENTION_MS - 1,
    ] {
        assert!(is_timestamp_fresh(timestamp, now));
        assert_eq!(
            cache.check_and_insert(KEY_ID, "n1", now + NONCE_RETENTION_MS, now),
            NonceCheck::Replayed,
            "now = first_seen + {}",
            now - first_seen
        );
    }
}

/// WP-P1R finding 7. Off by one at the edge of the window: the timestamp check is inclusive
/// (`|ts − now| ≤ 30 000`) but a nonce is forgotten when `expiry ≤ now`. A request stamped
/// exactly 30 s ahead of the runtime's clock (a host clock running fast, or a request held back
/// by an attacker) is remembered until `first_seen + 60 000`, and at that very millisecond its
/// timestamp is still fresh, so the replay is accepted. A one-millisecond window, but the
/// invariant "a nonce is remembered for as long as its timestamp is acceptable" does not hold.
/// Fixed in H4b: an entry is dropped only once its expiry is strictly in the past, and the
/// runtime sets the expiry to `timestamp + skew`.
#[test]
fn a_replay_at_the_window_edge_is_rejected() {
    let first_seen = 1_000_000_000_u64;
    let timestamp = first_seen + MAX_CLOCK_SKEW_MS;
    assert!(is_timestamp_fresh(timestamp, first_seen));
    let mut cache = ReplayCache::new(16);
    assert_eq!(
        cache.check_and_insert(KEY_ID, "n1", first_seen + NONCE_RETENTION_MS, first_seen),
        NonceCheck::Fresh
    );
    let replay_at = first_seen + NONCE_RETENTION_MS;
    assert!(
        is_timestamp_fresh(timestamp, replay_at),
        "the timestamp is still acceptable at the edge"
    );
    assert_eq!(
        cache.check_and_insert(KEY_ID, "n1", replay_at + NONCE_RETENTION_MS, replay_at),
        NonceCheck::Replayed,
        "the nonce was forgotten while its timestamp is still accepted"
    );
}
