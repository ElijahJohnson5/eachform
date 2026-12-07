//! Connection budgets of the runtime API (WP-P1R finding 4, H4b): no keep-alive before a valid
//! signed request, a separate budget for unauthenticated connections with eviction of the oldest,
//! a per-connection request cap and an idle timeout.
#![allow(
    clippy::expect_used,
    clippy::panic,
    clippy::unwrap_used,
    reason = "integration tests; clippy.toml's allow-*-in-tests only covers #[test] fns"
)]

mod support;
mod timing;

use std::net::SocketAddr;
use std::time::Duration;

use eachform_runtime::api::ApiOptions;
use support::{Fixture, Server, Signing, denied_input, envelope, sign_headers, test_options};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpStream;

use timing::NOT_HUNG;

const EVALUATE: &str = "/v1/evaluate-guard";

/// A header read timeout beyond [`NOT_HUNG`]: a connection closed within `NOT_HUNG` was closed by
/// something else (eviction, the idle timeout), however slowly a loaded machine gets there.
const HEADER_TIMEOUT: Duration = Duration::from_secs(NOT_HUNG.as_secs() * 2);

/// One response read off a keep-alive connection.
#[derive(Debug)]
struct Response {
    status: u16,
    head: String,
}

impl Response {
    fn closes(&self) -> bool {
        self.head
            .to_ascii_lowercase()
            .contains("\r\nconnection: close")
    }
}

/// A raw HTTP/1.1 client that keeps its connection open.
struct Client {
    stream: TcpStream,
    buffer: Vec<u8>,
}

impl Client {
    async fn connect(addr: SocketAddr) -> Self {
        Self {
            stream: TcpStream::connect(addr).await.unwrap(),
            buffer: Vec::new(),
        }
    }

    async fn health(&mut self) -> Option<Response> {
        self.exchange(b"GET /v1/health HTTP/1.1\r\nhost: runtime\r\n\r\n".to_vec())
            .await
    }

    async fn evaluate(&mut self) -> Option<Response> {
        let body = envelope("tenant-a", &denied_input());
        let mut request = format!(
            "POST {EVALUATE} HTTP/1.1\r\nhost: runtime\r\ncontent-type: application/json\r\ncontent-length: {}\r\n",
            body.len()
        );
        for (name, value) in sign_headers(&Signing::now(EVALUATE, &body)) {
            request.push_str(&format!("{name}: {value}\r\n"));
        }
        request.push_str("\r\n");
        let mut bytes = request.into_bytes();
        bytes.extend_from_slice(&body);
        self.exchange(bytes).await
    }

    /// Sends `request` and reads one response; `None` if the connection is closed first.
    async fn exchange(&mut self, request: Vec<u8>) -> Option<Response> {
        self.stream.write_all(&request).await.ok()?;
        tokio::time::timeout(NOT_HUNG, self.read_response())
            .await
            .expect("no response within NOT_HUNG")
    }

    async fn read_response(&mut self) -> Option<Response> {
        loop {
            if let Some(end) = self.buffer.windows(4).position(|w| w == b"\r\n\r\n") {
                let head = String::from_utf8_lossy(&self.buffer[..end]).into_owned();
                let length: usize = head
                    .lines()
                    .filter_map(|line| line.split_once(':'))
                    .find(|(name, _)| name.eq_ignore_ascii_case("content-length"))
                    .map_or(0, |(_, value)| value.trim().parse().unwrap());
                while self.buffer.len() < end + 4 + length {
                    self.fill().await?;
                }
                self.buffer.drain(..end + 4 + length);
                let status = head.split(' ').nth(1).unwrap().parse().unwrap();
                return Some(Response { status, head });
            }
            self.fill().await?;
        }
    }

    async fn fill(&mut self) -> Option<()> {
        let mut chunk = [0_u8; 8192];
        match self.stream.read(&mut chunk).await {
            Ok(0) | Err(_) => None,
            Ok(n) => {
                self.buffer.extend_from_slice(&chunk[..n]);
                Some(())
            }
        }
    }

    /// Whether the server closes the connection within `wait` (without sending anything more).
    async fn closed_within(&mut self, wait: Duration) -> bool {
        let mut chunk = [0_u8; 1024];
        matches!(
            tokio::time::timeout(wait, self.stream.read(&mut chunk)).await,
            Ok(Ok(0) | Err(_))
        )
    }
}

/// Waits until the server's side of `client`'s connection has completed the TCP handshake, that
/// is, sits in the listener's accept queue (or was already accepted).
///
/// Accept order decides which connection is oldest, and the server accepts in the order the
/// kernel *queued* the connections, which is not the order in which `connect` returned: `connect`
/// returns once the client has processed the SYN-ACK, but the server queues the connection only
/// once it has processed the client's ACK. Under load two back-to-back loopback handshakes finish
/// in the other order (measured on a loaded 16-core machine: 1 pair in 1000 with busy CPUs, 1 in
/// 100 with loopback traffic as well), so a test that needs one connection accepted before the
/// next waits here before it opens the next.
#[cfg(target_os = "linux")]
async fn queued_by_the_server(server: SocketAddr, client: &Client) {
    // `/proc/net/tcp`: `sl local_address rem_address st ...`, IPv4 addresses as the in-memory
    // `u32` in hex, ports in hex, state `01` = ESTABLISHED (a half-open one is `03`).
    fn entry(address: SocketAddr) -> String {
        let SocketAddr::V4(address) = address else {
            panic!("IPv4 loopback expected, got {address}")
        };
        format!(
            "{:08X}:{:04X}",
            u32::from_ne_bytes(address.ip().octets()),
            address.port()
        )
    }
    let (local, remote) = (entry(server), entry(client.stream.local_addr().unwrap()));
    let established = || {
        std::fs::read_to_string("/proc/net/tcp")
            .unwrap()
            .lines()
            .map(|line| line.split_whitespace().collect::<Vec<_>>())
            .any(|fields| fields.get(1..4) == Some(&[local.as_str(), remote.as_str(), "01"]))
    };
    tokio::time::timeout(NOT_HUNG, async {
        while !established() {
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
    })
    .await
    .expect("the server never completed the handshake");
}

/// Elsewhere the test relies on `connect` order, which a loaded machine can (rarely) reorder.
#[cfg(not(target_os = "linux"))]
async fn queued_by_the_server(_server: SocketAddr, _client: &Client) {}

/// Unauthenticated responses close the connection; once a signed request has passed, the
/// connection is kept alive, health included.
#[tokio::test(flavor = "multi_thread")]
async fn only_authenticated_connections_are_kept_alive() {
    let server = Server::start(Fixture::new()).await;

    let mut anonymous = Client::connect(server.addr).await;
    let health = anonymous.health().await.unwrap();
    assert_eq!(health.status, 200);
    assert!(health.closes(), "{}", health.head);
    assert!(anonymous.closed_within(NOT_HUNG).await);

    let mut host = Client::connect(server.addr).await;
    for _ in 0..3 {
        let reply = host.evaluate().await.unwrap();
        assert_eq!(reply.status, 200);
        assert!(!reply.closes(), "{}", reply.head);
    }
    let health = host.health().await.unwrap();
    assert_eq!(health.status, 200);
    assert!(!health.closes(), "{}", health.head);
    server.stop().await;
}

/// Slow unauthenticated connections (here: a request line and nothing more) are closed,
/// oldest first, when newer connections need room; a signed request on a new connection is
/// still served.
#[tokio::test(flavor = "multi_thread")]
async fn the_oldest_unauthenticated_connection_makes_room() {
    // The header timeout would also close the slow connections, but only after HEADER_TIMEOUT
    // (beyond NOT_HUNG): a close seen before that is the eviction.
    let options = ApiOptions {
        max_connections: 8,
        max_unauthenticated_connections: 2,
        header_read_timeout: HEADER_TIMEOUT,
        ..test_options()
    };
    let server = Server::start_with(Fixture::new(), options).await;

    let mut slow = Vec::new();
    for _ in 0..2 {
        let mut client = Client::connect(server.addr).await;
        client
            .stream
            .write_all(b"GET /v1/health HTTP/1.1\r\n")
            .await
            .unwrap();
        // Accept order decides who is oldest: queued before the next connection is opened.
        queued_by_the_server(server.addr, &client).await;
        slow.push(client);
    }
    let mut host = Client::connect(server.addr).await;
    let reply = host.evaluate().await.unwrap();
    assert_eq!(reply.status, 200);
    assert!(
        slow[0].closed_within(NOT_HUNG).await,
        "the oldest unauthenticated connection was not closed"
    );
    assert!(
        !slow[1].closed_within(Duration::from_millis(200)).await,
        "only one connection had to make room"
    );
    // The host's connection is authenticated now: more anonymous connections never close it.
    for _ in 0..4 {
        let mut anonymous = Client::connect(server.addr).await;
        assert_eq!(anonymous.health().await.unwrap().status, 200);
    }
    assert_eq!(host.evaluate().await.unwrap().status, 200);
    server.stop().await;
}

/// When every connection is taken, a new one closes an unauthenticated connection instead of
/// waiting behind it.
#[tokio::test(flavor = "multi_thread")]
async fn a_full_server_makes_room_by_closing_an_unauthenticated_connection() {
    // Waiting behind the anonymous connection would mean waiting for its header timeout,
    // HEADER_TIMEOUT, beyond the NOT_HUNG the new connection gets.
    let options = ApiOptions {
        max_connections: 3,
        max_unauthenticated_connections: 1,
        header_read_timeout: HEADER_TIMEOUT,
        ..test_options()
    };
    let server = Server::start_with(Fixture::new(), options).await;
    // Two authenticated keep-alive connections and one slow anonymous one fill the server.
    let mut hosts = Vec::new();
    for _ in 0..2 {
        let mut host = Client::connect(server.addr).await;
        assert_eq!(host.evaluate().await.unwrap().status, 200);
        hosts.push(host);
    }
    let mut slow = Client::connect(server.addr).await;
    slow.stream.write_all(b"GET /v1/he").await.unwrap();
    // Accepted after the new connection, the slow one would be admitted to a full server and
    // close the new one, which is still unauthenticated.
    queued_by_the_server(server.addr, &slow).await;

    let mut host = Client::connect(server.addr).await;
    let reply = tokio::time::timeout(NOT_HUNG, host.evaluate())
        .await
        .expect("the new connection waited behind the anonymous one")
        .unwrap();
    assert_eq!(reply.status, 200);
    assert!(slow.closed_within(NOT_HUNG).await);
    for host in &mut hosts {
        assert_eq!(host.evaluate().await.unwrap().status, 200);
    }
    server.stop().await;
}

/// A connection serves at most `max_requests_per_connection` requests.
#[tokio::test(flavor = "multi_thread")]
async fn keep_alive_connections_have_a_request_cap() {
    let options = ApiOptions {
        max_requests_per_connection: 3,
        ..test_options()
    };
    let server = Server::start_with(Fixture::new(), options).await;
    let mut host = Client::connect(server.addr).await;
    for _ in 0..2 {
        let reply = host.evaluate().await.unwrap();
        assert!(!reply.closes(), "{}", reply.head);
    }
    let last = host.evaluate().await.unwrap();
    assert_eq!(last.status, 200);
    assert!(last.closes(), "{}", last.head);
    assert!(host.closed_within(NOT_HUNG).await);
    server.stop().await;
}

/// Idle keep-alive connections are closed after `keep_alive_idle_timeout`, independently of the
/// (longer) header read timeout.
#[tokio::test(flavor = "multi_thread")]
async fn idle_keep_alive_connections_are_closed() {
    // Closed within NOT_HUNG means the idle timeout closed it: the header timeout is longer.
    let options = ApiOptions {
        keep_alive_idle_timeout: Duration::from_millis(300),
        header_read_timeout: HEADER_TIMEOUT,
        ..test_options()
    };
    let server = Server::start_with(Fixture::new(), options).await;
    let mut host = Client::connect(server.addr).await;
    assert_eq!(host.evaluate().await.unwrap().status, 200);
    assert!(
        host.closed_within(NOT_HUNG).await,
        "not closed by the idle timeout"
    );
    server.stop().await;
}

#[test]
fn the_unauthenticated_budget_is_below_the_total() {
    let options = |total, unauthenticated| ApiOptions {
        max_connections: total,
        max_unauthenticated_connections: unauthenticated,
        ..ApiOptions::default()
    };
    assert_eq!(
        ApiOptions::default().effective_unauthenticated_connections(),
        32
    );
    assert_eq!(options(4, 32).effective_unauthenticated_connections(), 3);
    assert_eq!(options(1, 32).effective_unauthenticated_connections(), 1);
    assert_eq!(options(8, 0).effective_unauthenticated_connections(), 1);
}
