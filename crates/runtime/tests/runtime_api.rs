//! The runtime's private HTTP API, end to end over TCP: a server on an ephemeral port, a temporary
//! copy of `tests/fixtures/local` with the compiled reference guard, and signed requests.
//!
//! Tenants in the fixture: `tenant-a` has `installation-compliance` with `jobs.read`; `tenant-b`
//! has nothing; `tenant-c` has the feature without grants (guard runs, panel withheld).
//!
//! Every response document is decoded as the canonical protocol document a host SDK would receive
//! (`Reply::document`): `runtime-health` here, `evaluation-outcome` and `slot-resolution` in
//! every `Server::post_ok`.
#![allow(
    clippy::expect_used,
    clippy::panic,
    clippy::unwrap_used,
    reason = "integration tests; clippy.toml's allow-*-in-tests only covers #[test] fns"
)]

mod support;

use std::time::{Duration, SystemTime};

use eachform_protocol::RuntimeHealthReport;
use eachform_runtime::api::ApiOptions;
use serde_json::{Value, json};
use support::{
    APP_ID, BUNDLE, Fixture, GENERATION, Server, Signing, TRACE_ID, denied_input, envelope,
    protocol_fixture, send, send_raw, sign_headers, slot_request,
};

const EVALUATE: &str = "/v1/evaluate-guard";
const RESOLVE: &str = "/v1/resolve-slot";

fn unavailable_kind(outcome: &Value) -> &str {
    assert_eq!(outcome["outcome"], "unavailable", "{outcome}");
    outcome["unavailable"]["kind"].as_str().unwrap()
}

#[tokio::test(flavor = "multi_thread")]
async fn health_is_public_and_routes_are_strict() {
    let server = Server::start(Fixture::new()).await;
    let health = send(server.addr, "GET", "/v1/health", &[], b"").await;
    assert_eq!(health.status, 200);
    assert!(matches!(
        health.document::<RuntimeHealthReport>(),
        RuntimeHealthReport::Known {
            generation: GENERATION,
            ..
        }
    ));
    assert_eq!(
        health.json(),
        json!({
            "status": "ok",
            "protocol": 1,
            "installationState": "known",
            "generation": GENERATION,
            "runtimeVersion": env!("CARGO_PKG_VERSION"),
            "mode": "local",
            "state": "active",
        })
    );
    assert_eq!(health.header("content-type"), Some("application/json"));
    assert_eq!(health.header("cache-control"), Some("no-store"));

    assert_eq!(
        send(server.addr, "POST", "/v1/health", &[], b"")
            .await
            .status,
        405
    );
    assert_eq!(
        send(server.addr, "GET", EVALUATE, &[], b"").await.status,
        405
    );
    assert_eq!(
        send(server.addr, "GET", "/v1/other", &[], b"").await.status,
        404
    );
    assert_eq!(send(server.addr, "GET", "/", &[], b"").await.status, 404);
    server.stop().await;
}

/// WP-P1R finding 12: health answers only for addresses, local and single-label names and
/// configured hosts, so a page that rebinds its own DNS name to the runtime cannot read it.
/// Signed routes ignore `Host`.
#[tokio::test(flavor = "multi_thread")]
async fn health_refuses_unexpected_host_names() {
    let options = ApiOptions {
        allowed_hosts: vec!["runtime.eachform.svc.cluster.local".into()],
        ..support::test_options()
    };
    let server = Server::start_with(Fixture::new(), options).await;
    let health = |host: &str| {
        format!("GET /v1/health HTTP/1.1\r\nhost: {host}\r\nconnection: close\r\n\r\n").into_bytes()
    };
    for host in [
        "127.0.0.1:7171",
        "localhost",
        "runtime:7171",
        "runtime.eachform.svc.cluster.local:7171",
    ] {
        let reply = send_raw(server.addr, &health(host)).await;
        assert_eq!(reply.status, 200, "{host}: {}", reply.text());
    }
    for host in ["evil.test:7171", "127.0.0.1.nip.io"] {
        let reply = send_raw(server.addr, &health(host)).await;
        assert_eq!(reply.status, 421, "{host}: {}", reply.text());
        assert_eq!(reply.json(), json!({ "error": "host_not_allowed" }));
    }
    // HTTP/1.0 without Host.
    let reply = send_raw(server.addr, b"GET /v1/health HTTP/1.0\r\n\r\n").await;
    assert_eq!(reply.status, 421, "{}", reply.text());

    // A signed request is served whatever `Host` says.
    let body = envelope("tenant-a", &denied_input());
    let mut request = format!(
        "POST {EVALUATE} HTTP/1.1\r\nhost: evil.test\r\nconnection: close\r\ncontent-type: application/json\r\ncontent-length: {}\r\n",
        body.len()
    );
    for (name, value) in sign_headers(&Signing::now(EVALUATE, &body)) {
        request.push_str(&format!("{name}: {value}\r\n"));
    }
    request.push_str("\r\n");
    let mut request = request.into_bytes();
    request.extend_from_slice(&body);
    let reply = send_raw(server.addr, &request).await;
    assert_eq!(reply.status, 200, "{}", reply.text());
    server.stop().await;
}

#[tokio::test(flavor = "multi_thread")]
async fn authentication_failures_are_401_with_an_empty_body() {
    // A runtime that has been up for longer than the skew window, so the window's old edge is
    // not cut off by the start-up floor (tested separately below).
    let options = ApiOptions {
        accept_timestamps_from: Some(SystemTime::now() - Duration::from_secs(120)),
        ..support::test_options()
    };
    let server = Server::start_with(Fixture::new(), options).await;
    let body = envelope("tenant-b", &denied_input());

    // The valid request works (and proves the cases below fail for the stated reason only).
    let valid = Signing::now(EVALUATE, &body);
    let ok = send(server.addr, "POST", EVALUATE, &sign_headers(&valid), &body).await;
    assert_eq!(ok.status, 200, "{}", ok.text());

    type Headers = Vec<(String, String)>;
    let mut cases: Vec<(&str, Headers, &str, Vec<u8>)> = Vec::new();
    cases.push(("no headers", Vec::new(), EVALUATE, body.clone()));
    // Replay of the exact request that just succeeded.
    cases.push((
        "replayed nonce",
        sign_headers(&valid),
        EVALUATE,
        body.clone(),
    ));

    let mut signing = Signing::now(EVALUATE, &body);
    signing.secret = vec![0x43; 32];
    cases.push((
        "wrong secret",
        sign_headers(&signing),
        EVALUATE,
        body.clone(),
    ));

    let mut signing = Signing::now(EVALUATE, &body);
    signing.key_id = "other-key".into();
    cases.push((
        "unknown key",
        sign_headers(&signing),
        EVALUATE,
        body.clone(),
    ));

    for (label, offset) in [
        ("timestamp too old", -31_000_i64),
        ("timestamp in the future", 31_000),
    ] {
        let mut signing = Signing::now(EVALUATE, &body);
        signing.timestamp = support::now_ms().saturating_add_signed(offset).to_string();
        cases.push((label, sign_headers(&signing), EVALUATE, body.clone()));
    }

    // Signed one body, sent another.
    let signing = Signing::now(EVALUATE, &body);
    let mut tampered = body.clone();
    tampered.push(b' ');
    cases.push(("tampered body", sign_headers(&signing), EVALUATE, tampered));

    // Signed for one path, sent to another.
    let signing = Signing::now(RESOLVE, &body);
    cases.push((
        "tampered path",
        sign_headers(&signing),
        EVALUATE,
        body.clone(),
    ));

    // The signed path must match byte for byte.
    let signing = Signing::now("/v1/evaluate-guard/", &body);
    cases.push((
        "trailing slash",
        sign_headers(&signing),
        EVALUATE,
        body.clone(),
    ));

    let mut signing = Signing::now(EVALUATE, &body);
    signing.method = "PUT".into();
    cases.push((
        "tampered method",
        sign_headers(&signing),
        EVALUATE,
        body.clone(),
    ));

    let mut signing = Signing::now(EVALUATE, &body);
    // Force a letter: a nonce of decimal digits only would be unchanged by upper-casing.
    signing.nonce = format!("a{}", &signing.nonce[1..]).to_uppercase();
    cases.push((
        "uppercase nonce",
        sign_headers(&signing),
        EVALUATE,
        body.clone(),
    ));

    let mut signing = Signing::now(EVALUATE, &body);
    signing.nonce = "abc".into();
    cases.push((
        "short nonce",
        sign_headers(&signing),
        EVALUATE,
        body.clone(),
    ));

    let mut headers = sign_headers(&Signing::now(EVALUATE, &body));
    headers[3].1 = headers[3].1.replace("v1=", "v2=");
    cases.push(("unknown scheme", headers, EVALUATE, body.clone()));

    let mut headers = sign_headers(&Signing::now(EVALUATE, &body));
    headers[1].1 = format!("{}.0", headers[1].1);
    cases.push(("malformed timestamp", headers, EVALUATE, body.clone()));

    let mut headers = sign_headers(&Signing::now(EVALUATE, &body));
    let repeated = headers[0].clone();
    headers.push(repeated);
    cases.push(("repeated key header", headers, EVALUATE, body.clone()));

    let mut headers = sign_headers(&Signing::now(EVALUATE, &body));
    headers.remove(2);
    cases.push(("missing nonce", headers, EVALUATE, body.clone()));

    for (label, headers, path, body) in cases {
        let reply = send(server.addr, "POST", path, &headers, &body).await;
        assert_eq!(reply.status, 401, "{label}: {}", reply.text());
        assert!(reply.body.is_empty(), "{label}: body {}", reply.text());
    }

    // The signed path never carries a query: a query string is a 400, signed or not.
    let signing = Signing::now(EVALUATE, &body);
    let path = format!("{EVALUATE}?debug=1");
    let reply = send(server.addr, "POST", &path, &sign_headers(&signing), &body).await;
    assert_eq!(reply.status, 400, "{}", reply.text());
    assert_eq!(reply.json()["error"], "query_not_allowed");

    // v1 bodies are never content-encoded.
    let signing = Signing::now(EVALUATE, &body);
    let mut headers = sign_headers(&signing);
    headers.push(("content-encoding".into(), "gzip".into()));
    let reply = send(server.addr, "POST", EVALUATE, &headers, &body).await;
    assert_eq!(reply.status, 400, "{}", reply.text());
    assert_eq!(reply.json()["error"], "content_encoding_not_supported");

    // The timestamp window is inclusive at 30 s (allow a little for the request in flight).
    let mut signing = Signing::now(EVALUATE, &body);
    signing.timestamp = (support::now_ms() - 29_000).to_string();
    let reply = send(
        server.addr,
        "POST",
        EVALUATE,
        &sign_headers(&signing),
        &body,
    )
    .await;
    assert_eq!(reply.status, 200, "{}", reply.text());
    server.stop().await;
}

/// The runtime accepts nothing stamped before it started (WP-P1R finding 6: a restart must not
/// reopen the replay window), and an operator may tighten the protocol's 30 s skew.
#[tokio::test(flavor = "multi_thread")]
async fn the_timestamp_window_starts_at_startup_and_can_be_tightened() {
    let options = ApiOptions {
        max_clock_skew: Duration::from_secs(5),
        accept_timestamps_from: Some(SystemTime::now() - Duration::from_secs(120)),
        ..support::test_options()
    };
    let server = Server::start_with(Fixture::new(), options).await;
    let body = envelope("tenant-b", &denied_input());
    for (offset, status) in [(-3_000_i64, 200), (-8_000, 401), (8_000, 401)] {
        let mut signing = Signing::now(EVALUATE, &body);
        signing.timestamp = support::now_ms().saturating_add_signed(offset).to_string();
        let reply = send(
            server.addr,
            "POST",
            EVALUATE,
            &sign_headers(&signing),
            &body,
        )
        .await;
        assert_eq!(reply.status, status, "{offset} ms: {}", reply.text());
    }
    server.stop().await;

    // Stamped one second before this runtime started: within the skew, still refused.
    let stamped = support::now_ms() - 1_000;
    let server = Server::start(Fixture::new()).await;
    let mut signing = Signing::now(EVALUATE, &body);
    signing.timestamp = stamped.to_string();
    let reply = send(
        server.addr,
        "POST",
        EVALUATE,
        &sign_headers(&signing),
        &body,
    )
    .await;
    assert_eq!(reply.status, 401, "{}", reply.text());
    assert!(reply.body.is_empty());
    server.stop().await;
}

#[tokio::test(flavor = "multi_thread")]
async fn a_full_replay_cache_fails_closed_with_503() {
    let options = support::ApiOptionsExt::with_replay_capacity(1);
    let server = Server::start_with(Fixture::new(), options).await;
    let body = envelope("tenant-b", &denied_input());
    assert_eq!(server.post(EVALUATE, &body).await.status, 200);
    // A second, valid request with a fresh nonce: the only slot holds a live nonce.
    let reply = server.post(EVALUATE, &body).await;
    assert_eq!(reply.status, 503, "{}", reply.text());
    assert_eq!(reply.json()["error"], "replay_cache_full");
    // An unsigned request is still a 401: nonces are recorded only after a valid signature.
    assert_eq!(
        send(server.addr, "POST", EVALUATE, &[], &body).await.status,
        401
    );
    server.stop().await;
}

#[tokio::test(flavor = "multi_thread")]
async fn tenant_a_guard_matches_the_shared_fixtures() {
    let server = Server::start(Fixture::new()).await;
    let guards: Value =
        serde_json::from_slice(&protocol_fixture("guards/installation-compliance.json")).unwrap();
    let cases = guards["cases"].as_object().unwrap();
    assert!(cases.len() >= 13);
    let mut denied = 0;
    for (path, expected) in cases {
        // The fixture's own bytes (pretty-printed, one with `500000.0`), as a host would send them.
        let body = protocol_fixture(path);
        let outcome = server.post_ok(EVALUATE, &body).await;
        assert_eq!(outcome["generation"], GENERATION, "{path}");
        assert_eq!(outcome["traceId"], TRACE_ID, "{path}");
        if expected["allowed"] == true {
            assert_eq!(outcome["outcome"], "allowed", "{path}: {outcome}");
            assert_eq!(outcome["reasons"], json!([]), "{path}");
        } else {
            denied += 1;
            assert_eq!(outcome["outcome"], "denied", "{path}: {outcome}");
            let reasons = outcome["reasons"].as_array().unwrap();
            assert_eq!(reasons.len(), 1, "{path}");
            assert_eq!(reasons[0]["feature"], "installation-compliance", "{path}");
            assert_eq!(reasons[0]["reasonCode"], expected["reasonCode"], "{path}");
        }
    }
    assert!(denied >= 5);
    server.stop().await;
}

#[tokio::test(flavor = "multi_thread")]
async fn tenants_without_installs_are_allowed_and_tenant_c_still_runs_the_guard() {
    let server = Server::start(Fixture::new()).await;
    let outcome = server
        .post_ok(EVALUATE, &envelope("tenant-b", &denied_input()))
        .await;
    assert_eq!(outcome["outcome"], "allowed", "{outcome}");
    assert_eq!(outcome["generation"], GENERATION);

    // Guards need no grants: tenant C has the feature without any.
    let outcome = server
        .post_ok(EVALUATE, &envelope("tenant-c", &denied_input()))
        .await;
    assert_eq!(outcome["outcome"], "denied", "{outcome}");
    server.stop().await;
}

#[tokio::test(flavor = "multi_thread")]
async fn evaluation_failures_are_unavailable_outcomes() {
    let server = Server::start(Fixture::new()).await;
    let base: Value = serde_json::from_slice(&envelope("tenant-a", &denied_input())).unwrap();
    let variant = |edit: &dyn Fn(&mut Value)| {
        let mut value = base.clone();
        edit(&mut value);
        serde_json::to_vec(&value).unwrap()
    };
    let cases: Vec<(&str, Vec<u8>)> = vec![
        (
            "input missing evidence",
            variant(&|v| {
                v["input"].as_object_mut().unwrap().remove("evidence");
            }),
        ),
        (
            "input wrong type",
            variant(&|v| v["input"]["job"]["valueCents"] = json!("lots")),
        ),
        (
            "input extra field",
            variant(&|v| v["input"]["actor"] = json!({ "id": "x" })),
        ),
        // Also for a tenant without installs: input is validated before anything else.
        (
            "tenant B invalid input",
            variant(&|v| {
                v["context"]["tenantId"] = json!("tenant-b");
                v["input"] = json!({});
            }),
        ),
        (
            "unknown hook",
            variant(&|v| v["hook"] = json!("job.beforeDelete")),
        ),
        (
            "hook version mismatch",
            variant(&|v| v["hookVersion"] = json!("2.0.0")),
        ),
        (
            "app mismatch",
            variant(&|v| v["context"]["appId"] = json!("app_other")),
        ),
        (
            "environment mismatch",
            variant(&|v| v["context"]["environment"] = json!("production")),
        ),
    ];
    for (label, body) in cases {
        let outcome = server.post_ok(EVALUATE, &body).await;
        assert_eq!(unavailable_kind(&outcome), "invalid_input", "{label}");
        assert!(outcome["unavailable"].get("feature").is_none(), "{label}");
        assert_eq!(outcome["generation"], GENERATION, "{label}");
        assert_eq!(outcome["traceId"], TRACE_ID, "{label}");
    }

    // Not a guard envelope at all: there is no trace id to answer with.
    for (label, body) in [
        ("not json", b"nope".to_vec()),
        ("unknown member", variant(&|v| v["extra"] = json!(1))),
        (
            "bad trace id",
            variant(&|v| v["context"]["traceId"] = json!("x")),
        ),
        (
            "duplicate member",
            br#"{"protocol":1,"protocol":1}"#.to_vec(),
        ),
    ] {
        let reply = server.post(EVALUATE, &body).await;
        assert_eq!(reply.status, 400, "{label}: {}", reply.text());
        assert_eq!(reply.json()["error"], "invalid_envelope", "{label}");
    }
    server.stop().await;
}

#[tokio::test(flavor = "multi_thread")]
async fn unknown_installation_state_answers_503_until_a_reload_succeeds() {
    let server = Server::start(Fixture::new()).await;
    let guard = envelope("tenant-b", &denied_input());
    let slot = slot_request("tenant-b", &json!({ "jobId": "job_123" }));

    // Break the bundle (digest mismatch) and reload: the state becomes unknown.
    server
        .fixture
        .write(&format!("{BUNDLE}/ui/inspection-panel.json"), b"{}");
    let error = server.reload().await.unwrap_err();
    assert!(error.contains("digest"), "{error}");

    let health = send(server.addr, "GET", "/v1/health", &[], b"").await;
    assert!(matches!(
        health.document::<RuntimeHealthReport>(),
        RuntimeHealthReport::Unknown { .. }
    ));
    let health = health.json();
    assert_eq!(health["installationState"], "unknown");
    assert!(health.get("generation").is_none());
    // Never "nothing installed": tenant B is refused too.
    let reply = server.post(EVALUATE, &guard).await;
    assert_eq!(reply.status, 503, "{}", reply.text());
    assert_eq!(server.post(RESOLVE, &slot).await.status, 503);
    // Authentication still comes first.
    let unsigned = send(server.addr, "POST", EVALUATE, &[], &guard).await;
    assert_eq!(unsigned.status, 401);

    // Restore the bundle with a new generation: known again.
    server
        .fixture
        .edit_json("eachform.local.json", |c| c["generation"] = json!(8));
    let source = std::fs::read(
        std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("tests/fixtures/local")
            .join(BUNDLE)
            .join("ui/inspection-panel.json"),
    )
    .unwrap();
    server
        .fixture
        .write(&format!("{BUNDLE}/ui/inspection-panel.json"), &source);
    assert_eq!(server.reload().await, Ok(8));
    let outcome = server.post_ok(EVALUATE, &guard).await;
    assert_eq!(outcome["outcome"], "allowed");
    assert_eq!(outcome["generation"], 8);
    server.stop().await;
}

#[tokio::test(flavor = "multi_thread")]
async fn resolve_slot_returns_granted_panels_with_substituted_data() {
    let server = Server::start(Fixture::new()).await;
    let resolution = server
        .post_ok(
            RESOLVE,
            &slot_request("tenant-a", &json!({ "jobId": "job_123" })),
        )
        .await;
    let tree: Value = server
        .fixture
        .json(&format!("{BUNDLE}/ui/inspection-panel.json"));
    assert_eq!(
        resolution,
        json!({
            "generation": GENERATION,
            "traceId": TRACE_ID,
            "panels": [{
                "feature": "installation-compliance",
                "panelId": "inspection-panel",
                "tree": tree,
                "data": { "job": { "resource": "jobs.get", "input": { "jobId": "job_123" } } }
            }]
        })
    );

    // Tenant B: nothing installed.
    let resolution = server
        .post_ok(
            RESOLVE,
            &slot_request("tenant-b", &json!({ "jobId": "job_123" })),
        )
        .await;
    assert_eq!(resolution["panels"], json!([]));
    assert_eq!(resolution["generation"], GENERATION);

    // Tenant C: installed, but `jobs.read` is not granted: the panel is withheld.
    let resolution = server
        .post_ok(
            RESOLVE,
            &slot_request("tenant-c", &json!({ "jobId": "job_123" })),
        )
        .await;
    assert_eq!(resolution["panels"], json!([]));
    server.stop().await;
}

#[tokio::test(flavor = "multi_thread")]
async fn resolve_slot_rejects_invalid_requests() {
    let server = Server::start(Fixture::new()).await;
    let base: Value =
        serde_json::from_slice(&slot_request("tenant-a", &json!({ "jobId": "job_123" }))).unwrap();
    let variant = |edit: &dyn Fn(&mut Value)| {
        let mut value = base.clone();
        edit(&mut value);
        serde_json::to_vec(&value).unwrap()
    };
    let cases: Vec<(&str, Vec<u8>, &str)> = vec![
        (
            "slot context fails the schema",
            variant(&|v| v["slotContext"] = json!({ "jobId": 5 })),
            "invalid_slot_context",
        ),
        (
            "slot context extra field",
            variant(&|v| v["slotContext"]["tenantId"] = json!("tenant-b")),
            "invalid_slot_context",
        ),
        (
            "unknown slot",
            variant(&|v| v["slot"] = json!("job.list.header")),
            "unknown_slot",
        ),
        (
            "slot version",
            variant(&|v| v["slotVersion"] = json!("2.0.0")),
            "slot_version_mismatch",
        ),
        (
            "app mismatch",
            variant(&|v| v["context"]["appId"] = json!("app_other")),
            "context_mismatch",
        ),
        (
            "unknown member",
            variant(&|v| v["extra"] = json!(true)),
            "invalid_slot_request",
        ),
        (
            "bad context",
            variant(&|v| v["context"]["actor"]["roles"] = json!("admin")),
            "invalid_slot_request",
        ),
        ("not json", b"[".to_vec(), "invalid_slot_request"),
    ];
    for (label, body, code) in cases {
        let reply = server.post(RESOLVE, &body).await;
        assert_eq!(reply.status, 400, "{label}: {}", reply.text());
        assert_eq!(reply.json()["error"], code, "{label}");
    }
    server.stop().await;
}

#[tokio::test(flavor = "multi_thread")]
async fn bodies_over_the_limit_are_refused_before_they_are_read() {
    let server = Server::start(Fixture::new()).await;
    let limit = 64 * 1024;

    // Declared too large: refused from the header (after the signature headers' cheap checks).
    let body = vec![b' '; limit + 1];
    let reply = server.post(EVALUATE, &body).await;
    assert_eq!(reply.status, 400, "{}", reply.text());
    assert_eq!(reply.json()["error"], "body_too_large");

    // Streamed (chunked) past the limit: cut while reading.
    let signing = Signing::now(EVALUATE, &body);
    let mut request = format!(
        "POST {EVALUATE} HTTP/1.1\r\nhost: runtime\r\nconnection: close\r\ntransfer-encoding: chunked\r\n"
    );
    for (name, value) in sign_headers(&signing) {
        request.push_str(&format!("{name}: {value}\r\n"));
    }
    request.push_str("\r\n");
    let mut request = request.into_bytes();
    for chunk in body.chunks(8192) {
        request.extend_from_slice(format!("{:x}\r\n", chunk.len()).as_bytes());
        request.extend_from_slice(chunk);
        request.extend_from_slice(b"\r\n");
    }
    request.extend_from_slice(b"0\r\n\r\n");
    let reply = send_raw(server.addr, &request).await;
    assert_eq!(reply.status, 400);
    assert_eq!(reply.json()["error"], "body_too_large");

    // Unauthenticated oversize requests never get past the header checks.
    let reply = send(server.addr, "POST", EVALUATE, &[], &body).await;
    assert_eq!(reply.status, 401);

    // Exactly at the limit is read (and then rejected as a document).
    let body = vec![b' '; limit];
    let reply = server.post(EVALUATE, &body).await;
    assert_eq!(reply.status, 400);
    assert_eq!(reply.json()["error"], "invalid_envelope");
    server.stop().await;
}

#[tokio::test(flavor = "multi_thread")]
async fn shutdown_drains_and_stops_accepting() {
    let server = Server::start(Fixture::new()).await;
    let addr = server.addr;
    server.stop().await;
    assert!(tokio::net::TcpStream::connect(addr).await.is_err());
}

#[test]
fn fixture_ids_match_the_shared_protocol_fixtures() {
    let envelope: Value = serde_json::from_slice(&protocol_fixture(
        "valid/guard-envelope/jbc-commercial-500001-no-evidence.json",
    ))
    .unwrap();
    assert_eq!(envelope["context"]["appId"], APP_ID);
}
