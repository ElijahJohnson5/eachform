//! Response authentication (`protocol/README.md`, "Signed responses"; boundary review finding
//! 1): every response to a request whose signature verified carries a MAC under the response
//! key, over the status and the exact body bytes sent; nothing else does.
#![allow(
    clippy::expect_used,
    clippy::panic,
    clippy::unwrap_used,
    reason = "integration tests; clippy.toml's allow-*-in-tests only covers #[test] fns"
)]

mod support;

use eachform_protocol::signing;
use serde_json::json;
use support::{
    BUNDLE, Fixture, KEY_ID, Reply, Server, Signing, denied_input, envelope, response_mac_valid,
    send, sign_headers, slot_request, unsigned_response,
};

const EVALUATE: &str = "/v1/evaluate-guard";
const RESOLVE: &str = "/v1/resolve-slot";

/// `reply` carries a valid MAC for `signing`, and it stops verifying when the status or a body
/// byte changes (so the check is not vacuous).
fn assert_authenticated(label: &str, signing: &Signing, reply: &Reply) {
    assert!(
        response_mac_valid(signing, reply),
        "{label}: {} {}",
        reply.status,
        reply.text()
    );
    assert_eq!(
        reply.header(signing::HEADER_KEY_ID),
        Some(KEY_ID),
        "{label}"
    );
    let relabelled = Reply {
        status: if reply.status == 200 { 503 } else { 200 },
        headers: reply.headers.clone(),
        body: reply.body.clone(),
    };
    assert!(!response_mac_valid(signing, &relabelled), "{label}: status");
    let mut body = reply.body.clone();
    body.push(b' ');
    let edited = Reply {
        status: reply.status,
        headers: reply.headers.clone(),
        body,
    };
    assert!(!response_mac_valid(signing, &edited), "{label}: body");
}

#[tokio::test(flavor = "multi_thread")]
async fn responses_to_verified_requests_carry_a_valid_mac() {
    let server = Server::start(Fixture::new()).await;

    let (signing, reply) = server
        .post_signed(EVALUATE, &envelope("tenant-a", &denied_input()))
        .await;
    assert_eq!(reply.json()["outcome"], "denied");
    assert_authenticated("evaluate-guard denied", &signing, &reply);

    let (signing, reply) = server
        .post_signed(EVALUATE, &envelope("tenant-b", &denied_input()))
        .await;
    assert_eq!(reply.json()["outcome"], "allowed");
    assert_authenticated("evaluate-guard allowed", &signing, &reply);

    let (signing, reply) = server
        .post_signed(
            RESOLVE,
            &slot_request("tenant-a", &json!({ "jobId": "job_123" })),
        )
        .await;
    assert_eq!(reply.status, 200, "{}", reply.text());
    assert_authenticated("resolve-slot", &signing, &reply);

    // 400s found after verification.
    let (signing, reply) = server.post_signed(EVALUATE, b"{}").await;
    assert_eq!(reply.status, 400);
    assert_eq!(reply.json()["error"], "invalid_envelope");
    assert_authenticated("invalid envelope", &signing, &reply);

    let mut request: serde_json::Value =
        serde_json::from_slice(&slot_request("tenant-a", &json!({ "jobId": "job_123" }))).unwrap();
    request["slot"] = json!("billing.invoice.sidebar");
    let (signing, reply) = server
        .post_signed(RESOLVE, &serde_json::to_vec(&request).unwrap())
        .await;
    assert_eq!(reply.status, 400);
    assert_eq!(reply.json()["error"], "unknown_slot");
    assert_authenticated("unknown slot", &signing, &reply);
    server.stop().await;
}

#[tokio::test(flavor = "multi_thread")]
async fn post_verification_503s_carry_a_valid_mac() {
    let options = support::ApiOptionsExt::with_replay_capacity(1);
    let server = Server::start_with(Fixture::new(), options).await;
    let body = envelope("tenant-b", &denied_input());
    assert_eq!(server.post(EVALUATE, &body).await.status, 200);
    let (signing, reply) = server.post_signed(EVALUATE, &body).await;
    assert_eq!(reply.status, 503);
    assert_eq!(reply.json()["error"], "replay_cache_full");
    assert_authenticated("replay cache full", &signing, &reply);
    server.stop().await;

    let server = Server::start(Fixture::new()).await;
    server
        .fixture
        .write(&format!("{BUNDLE}/ui/inspection-panel.json"), b"{}");
    assert!(server.reload().await.is_err());
    for path in [EVALUATE, RESOLVE] {
        let body = if path == EVALUATE {
            envelope("tenant-b", &denied_input())
        } else {
            slot_request("tenant-b", &json!({ "jobId": "job_123" }))
        };
        let (signing, reply) = server.post_signed(path, &body).await;
        assert_eq!(reply.status, 503, "{path}");
        assert_eq!(reply.json()["error"], "installation_state_unknown");
        assert_authenticated(path, &signing, &reply);
    }
    server.stop().await;
}

#[tokio::test(flavor = "multi_thread")]
async fn unauthenticated_requests_get_no_mac() {
    let server = Server::start(Fixture::new()).await;
    let body = envelope("tenant-b", &denied_input());

    // 401: no headers, a wrong secret, and a replay of a request whose signature is valid.
    let reply = send(server.addr, "POST", EVALUATE, &[], &body).await;
    assert_eq!(reply.status, 401);
    assert!(unsigned_response(&reply), "no headers");
    let mut wrong = Signing::now(EVALUATE, &body);
    wrong.secret = vec![0x43; 32];
    let reply = send(server.addr, "POST", EVALUATE, &sign_headers(&wrong), &body).await;
    assert_eq!(reply.status, 401);
    assert!(unsigned_response(&reply), "wrong secret");
    let valid = Signing::now(EVALUATE, &body);
    let first = send(server.addr, "POST", EVALUATE, &sign_headers(&valid), &body).await;
    assert!(response_mac_valid(&valid, &first));
    let replayed = send(server.addr, "POST", EVALUATE, &sign_headers(&valid), &body).await;
    assert_eq!(replayed.status, 401);
    assert!(unsigned_response(&replayed), "replayed nonce");

    // 400s sent before the signature is checked, even with valid signature headers.
    let query = format!("{EVALUATE}?x=1");
    let signing = Signing::now(EVALUATE, &body);
    let reply = send(server.addr, "POST", &query, &sign_headers(&signing), &body).await;
    assert_eq!(reply.status, 400);
    assert_eq!(reply.json()["error"], "query_not_allowed");
    assert!(unsigned_response(&reply), "query");

    let signing = Signing::now(EVALUATE, &body);
    let mut headers = sign_headers(&signing);
    headers.push(("content-encoding".into(), "gzip".into()));
    let reply = send(server.addr, "POST", EVALUATE, &headers, &body).await;
    assert_eq!(reply.status, 400);
    assert!(unsigned_response(&reply), "content-encoding");

    let oversize = vec![b' '; 64 * 1024 + 1];
    let (_, reply) = server.post_signed(EVALUATE, &oversize).await;
    assert_eq!(reply.status, 400);
    assert_eq!(reply.json()["error"], "body_too_large");
    assert!(unsigned_response(&reply), "oversize");

    // Unauthenticated routes: health (advisory only), 404, 405.
    let health = send(server.addr, "GET", "/v1/health", &[], b"").await;
    assert_eq!(health.status, 200);
    assert!(unsigned_response(&health), "health");
    let signing = Signing::now("/v1/other", &body);
    let reply = send(
        server.addr,
        "POST",
        "/v1/other",
        &sign_headers(&signing),
        &body,
    )
    .await;
    assert_eq!(reply.status, 404);
    assert!(unsigned_response(&reply), "404");
    let reply = send(server.addr, "GET", EVALUATE, &[], b"").await;
    assert_eq!(reply.status, 405);
    assert!(unsigned_response(&reply), "405");
    server.stop().await;
}
