//! WP-P1R boundary review: the runtime's HTTP/1.1 surface (request parsing, canonical paths,
//! smuggling, connection admission). See `docs/phase1/boundary-review.md`.
//!
//! Enabled tests pin properties that held under attack. `#[ignore]`d tests assert the property
//! the review expected and fail today; each names its finding (`WP-P1R finding N`). Run them with
//! `cargo nextest run -p eachform-runtime --test review_boundary_http --run-ignored only`.
#![allow(
    clippy::expect_used,
    clippy::panic,
    clippy::unwrap_used,
    reason = "integration tests; clippy.toml's allow-*-in-tests only covers #[test] fns"
)]

mod support;
mod timing;

use std::net::SocketAddr;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Duration;

use eachform_runtime::api::ApiOptions;
use serde_json::Value;
use support::{Fixture, Server, Signing, denied_input, envelope, send, sign_headers, test_options};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpStream;

use timing::NOT_HUNG;

const EVALUATE: &str = "/v1/evaluate-guard";
const HEALTH_REQUEST: &[u8] = b"GET /v1/health HTTP/1.1\r\nhost: runtime\r\n\r\n";

/// Writes `request` on a fresh keep-alive connection, half-closes nothing, and collects whatever
/// the server sends until it closes the connection or [`NOT_HUNG`] passes. Waiting for the close
/// rather than a short timer is what shows that no second (smuggled) response follows, however
/// slowly a loaded machine answers.
async fn exchange(addr: SocketAddr, request: &[u8]) -> Vec<u8> {
    let wait = NOT_HUNG;
    let mut stream = TcpStream::connect(addr).await.unwrap();
    let _ = stream.write_all(request).await;
    let mut received = Vec::new();
    let _ = tokio::time::timeout(wait, async {
        let mut buffer = [0_u8; 8192];
        loop {
            match stream.read(&mut buffer).await {
                Ok(0) | Err(_) => break,
                Ok(n) => received.extend_from_slice(&buffer[..n]),
            }
        }
    })
    .await;
    received
}

/// Number of HTTP responses (status lines) in `bytes`.
fn responses(bytes: &[u8]) -> usize {
    String::from_utf8_lossy(bytes).matches("HTTP/1.1 ").count()
}

fn status_of(bytes: &[u8]) -> u16 {
    String::from_utf8_lossy(bytes)
        .split(' ')
        .nth(1)
        .and_then(|code| code.parse().ok())
        .unwrap_or_else(|| panic!("no status line: {}", String::from_utf8_lossy(bytes)))
}

fn head(method: &str, target: &str, headers: &[(String, String)], extra: &str) -> String {
    let mut head = format!(
        "{method} {target} HTTP/1.1\r\nhost: runtime\r\ncontent-type: application/json\r\n{extra}"
    );
    for (name, value) in headers {
        head.push_str(&format!("{name}: {value}\r\n"));
    }
    head.push_str("\r\n");
    head
}

/// Request smuggling: a request hidden in a body the runtime refuses without reading must never be
/// parsed as a second request on the same connection, whatever the early-exit path.
#[tokio::test(flavor = "multi_thread")]
async fn a_request_hidden_in_an_unread_body_is_never_parsed() {
    let server = Server::start(Fixture::new()).await;
    let hidden = HEALTH_REQUEST;

    // 1. Unsigned: 401 before the body is read. Small body, exactly the hidden request.
    let request = [
        head(
            "POST",
            EVALUATE,
            &[],
            &format!("content-length: {}\r\n", hidden.len()),
        )
        .into_bytes(),
        hidden.to_vec(),
    ]
    .concat();
    let bytes = exchange(server.addr, &request).await;
    assert_eq!(status_of(&bytes), 401);
    assert_eq!(responses(&bytes), 1, "{}", String::from_utf8_lossy(&bytes));

    // 2. A query string: 400 before the body is read.
    let signing = Signing::now(EVALUATE, hidden);
    let request = [
        head(
            "POST",
            "/v1/evaluate-guard?x=1",
            &sign_headers(&signing),
            &format!("content-length: {}\r\n", hidden.len()),
        )
        .into_bytes(),
        hidden.to_vec(),
    ]
    .concat();
    let bytes = exchange(server.addr, &request).await;
    assert_eq!(status_of(&bytes), 400);
    assert_eq!(responses(&bytes), 1, "{}", String::from_utf8_lossy(&bytes));

    // 3. Declared body over the limit: 400 before reading; the hidden request is at the start of
    //    the (partially sent) body.
    let signing = Signing::now(EVALUATE, b"");
    let request = [
        head(
            "POST",
            EVALUATE,
            &sign_headers(&signing),
            "content-length: 70000\r\n",
        )
        .into_bytes(),
        hidden.to_vec(),
    ]
    .concat();
    let bytes = exchange(server.addr, &request).await;
    assert_eq!(status_of(&bytes), 400);
    assert_eq!(responses(&bytes), 1, "{}", String::from_utf8_lossy(&bytes));
    server.stop().await;
}

/// Framing ambiguity: `Content-Length` plus `Transfer-Encoding` is handled per RFC 9112 (chunked
/// wins, connection closed), and two different lengths are refused. No CL.TE / TE.CL desync.
#[tokio::test(flavor = "multi_thread")]
async fn ambiguous_framing_is_refused() {
    let server = Server::start(Fixture::new()).await;
    let body = envelope("tenant-a", &denied_input());
    let signing = Signing::now(EVALUATE, &body);

    // CL + TE (chunked), with a request queued behind the chunked body. RFC 9112 §6.1: the
    // chunked framing wins and the server closes the connection afterwards. hyper does exactly
    // that: the body it hashes is the de-chunked envelope (so the signature over it verifies and
    // the guard runs), and the queued request is never parsed.
    let chunked = format!("{:x}\r\n", body.len());
    let request = [
        head(
            "POST",
            EVALUATE,
            &sign_headers(&signing),
            "content-length: 4\r\ntransfer-encoding: chunked\r\n",
        )
        .into_bytes(),
        chunked.into_bytes(),
        body.clone(),
        b"\r\n0\r\n\r\n".to_vec(),
        HEALTH_REQUEST.to_vec(),
    ]
    .concat();
    let bytes = exchange(server.addr, &request).await;
    let text = String::from_utf8_lossy(&bytes);
    assert_eq!(responses(&bytes), 1, "{text}");
    assert_eq!(status_of(&bytes), 200, "{text}");
    assert!(text.contains("\"outcome\":\"denied\""), "{text}");
    assert!(
        text.to_ascii_lowercase().contains("connection: close"),
        "{text}"
    );

    // Two different Content-Length values.
    let signing = Signing::now(EVALUATE, &body);
    let request = [
        head(
            "POST",
            EVALUATE,
            &sign_headers(&signing),
            &format!(
                "content-length: {}\r\ncontent-length: {}\r\n",
                body.len(),
                body.len() + 1
            ),
        )
        .into_bytes(),
        body.clone(),
    ]
    .concat();
    let bytes = exchange(server.addr, &request).await;
    assert_eq!(
        status_of(&bytes),
        400,
        "{}",
        String::from_utf8_lossy(&bytes)
    );
    server.stop().await;
}

/// A chunked body is hashed as the bytes it decodes to (what the SDK signed), and the 64 KiB cap
/// also applies to chunked bodies, which declare no length.
#[tokio::test(flavor = "multi_thread")]
async fn chunked_bodies_are_signed_and_capped_like_any_other() {
    let server = Server::start(Fixture::new()).await;
    let body = envelope("tenant-b", &denied_input());
    let (first, second) = body.split_at(body.len() / 2);
    let signing = Signing::now(EVALUATE, &body);
    let request = [
        head(
            "POST",
            EVALUATE,
            &sign_headers(&signing),
            "transfer-encoding: chunked\r\nconnection: close\r\n",
        )
        .into_bytes(),
        format!("{:x}\r\n", first.len()).into_bytes(),
        first.to_vec(),
        format!("\r\n{:x}\r\n", second.len()).into_bytes(),
        second.to_vec(),
        b"\r\n0\r\n\r\n".to_vec(),
    ]
    .concat();
    let bytes = exchange(server.addr, &request).await;
    assert_eq!(
        status_of(&bytes),
        200,
        "{}",
        String::from_utf8_lossy(&bytes)
    );

    // 70 000 bytes in 7 chunks, no Content-Length: cut at 64 KiB.
    let big = vec![b' '; 70_000];
    let signing = Signing::now(EVALUATE, &big);
    let mut request = head(
        "POST",
        EVALUATE,
        &sign_headers(&signing),
        "transfer-encoding: chunked\r\nconnection: close\r\n",
    )
    .into_bytes();
    for chunk in big.chunks(10_000) {
        request.extend(format!("{:x}\r\n", chunk.len()).into_bytes());
        request.extend_from_slice(chunk);
        request.extend_from_slice(b"\r\n");
    }
    request.extend_from_slice(b"0\r\n\r\n");
    let bytes = exchange(server.addr, &request).await;
    assert_eq!(
        status_of(&bytes),
        400,
        "{}",
        String::from_utf8_lossy(&bytes)
    );
    assert!(String::from_utf8_lossy(&bytes).contains("body_too_large"));
    server.stop().await;
}

/// Path confusion: routing compares the raw path byte for byte, so a request correctly signed over
/// a non-canonical spelling of a route (`//`, dot segments, percent-encoding, case) is never
/// evaluated. The absolute form addresses the same path, and the signature covers that path.
#[tokio::test(flavor = "multi_thread")]
async fn only_the_canonical_route_spelling_is_evaluated() {
    let server = Server::start(Fixture::new()).await;
    let body = envelope("tenant-a", &denied_input());
    for variant in [
        "//v1/evaluate-guard",
        "/v1//evaluate-guard",
        "/v1/./evaluate-guard",
        "/v2/../v1/evaluate-guard",
        "/v1/evaluate%2Dguard",
        "/v1/%65valuate-guard",
        "/V1/evaluate-guard",
        "/v1/Evaluate-Guard",
        "/v1/evaluate-guard/",
        "/v1/evaluate-guard;x",
    ] {
        let signing = Signing::now(variant, &body);
        let reply = send(server.addr, "POST", variant, &sign_headers(&signing), &body).await;
        assert_eq!(reply.status, 404, "{variant}: {}", reply.text());
    }

    // Absolute form: hyper exposes the path, which is what was signed. Same route, same result.
    let signing = Signing::now(EVALUATE, &body);
    let reply = send(
        server.addr,
        "POST",
        "http://elsewhere.invalid/v1/evaluate-guard",
        &sign_headers(&signing),
        &body,
    )
    .await;
    assert_eq!(reply.status, 200, "{}", reply.text());
    let outcome: Value = reply.json();
    assert_eq!(outcome["outcome"], "denied");

    // Lower-case method: hyper keeps the method as sent; the route needs `POST`.
    let mut signing = Signing::now(EVALUATE, &body);
    signing.method = "post".into();
    let reply = send(
        server.addr,
        "post",
        EVALUATE,
        &sign_headers(&signing),
        &body,
    )
    .await;
    assert_eq!(reply.status, 405, "{}", reply.text());
    server.stop().await;
}

/// WP-P1R finding 4 (connection admission). `max_connections` is shared by unauthenticated and
/// signed traffic, and permits are taken before anything is known about the peer. Unauthenticated
/// clients that keep connections busy (here: polling the public health route on keep-alive, which
/// restarts the header timeout after every request) hold every slot indefinitely, so a signed
/// guard request is never read and the SDK fails closed (`timeout`) for every tenant. Fixed in
/// H4b: unauthenticated connections are never kept alive and have their own budget (`api::server`).
#[tokio::test(flavor = "multi_thread")]
async fn unauthenticated_clients_cannot_starve_signed_requests() {
    let options = ApiOptions {
        max_connections: 4,
        header_read_timeout: Duration::from_millis(500),
        ..test_options()
    };
    let server = Server::start_with(Fixture::new(), options).await;
    let addr = server.addr;

    // Four attackers, no key: keep-alive health polls every 200 ms until the signed call is
    // answered (or the server closes them). Each reports once its first poll was answered, i.e.
    // once it holds a connection slot.
    let done = Arc::new(AtomicBool::new(false));
    let (holding_tx, mut holding) = tokio::sync::mpsc::channel(4);
    let attackers: Vec<_> = (0..4)
        .map(|_| {
            let (done, holding_tx) = (Arc::clone(&done), holding_tx.clone());
            tokio::spawn(async move {
                let mut stream = TcpStream::connect(addr).await.unwrap();
                let mut buffer = [0_u8; 4096];
                let mut first = true;
                while !done.load(Ordering::Acquire) {
                    let answered = stream.write_all(HEALTH_REQUEST).await.is_ok()
                        && !matches!(stream.read(&mut buffer).await, Ok(0) | Err(_));
                    if std::mem::take(&mut first) {
                        holding_tx.send(()).await.unwrap();
                    }
                    if !answered {
                        break;
                    }
                    tokio::time::sleep(Duration::from_millis(200)).await;
                }
            })
        })
        .collect();
    for _ in 0..4 {
        holding.recv().await.unwrap();
    }

    // The genuine host: one signed guard call. Before H4b it was never served while the attackers
    // kept polling (they poll until it is answered), so any finite bound tells the two apart; it
    // is NOT_HUNG rather than a tight budget so that a loaded machine cannot fail it.
    let body = envelope("tenant-a", &denied_input());
    let served = tokio::time::timeout(
        NOT_HUNG,
        send(
            addr,
            "POST",
            EVALUATE,
            &sign_headers(&Signing::now(EVALUATE, &body)),
            &body,
        ),
    )
    .await;
    done.store(true, Ordering::Release);
    for attacker in attackers {
        attacker.await.unwrap();
    }
    let reply = served.expect(
        "the signed request was not served while unauthenticated clients held every connection",
    );
    assert_eq!(reply.status, 200);
    server.stop().await;
}
