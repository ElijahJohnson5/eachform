//! HTTP/1.1 accept loop with connection budgets, timeouts and graceful shutdown.
//!
//! Connection budgets (WP-P1R finding 4). Anyone who can connect can hold a connection without a
//! key, for example by polling the unauthenticated health route on keep-alive. So:
//!
//! - **Total:** at most [`ApiOptions::max_connections`] connections are served at once.
//! - **Unauthenticated:** a connection counts as unauthenticated until one of its requests passes
//!   signature and nonce checks (the handler then [authenticates](ConnectionHandle) it). At most
//!   [`ApiOptions::max_unauthenticated_connections`] of them exist at once (always fewer than the
//!   total). When a new connection would exceed either budget, the oldest unauthenticated
//!   connection, preferring one with no request in progress, is closed to make room; only
//!   authenticated connections make a new connection wait in the backlog. A caller without the
//!   key can therefore hold at most the unauthenticated budget, and only until newer connections
//!   push it out, while the host's keep-alive connections stay reserved.
//! - **No keep-alive before authentication:** every response on an unauthenticated connection
//!   (health, 401, the 400s sent before the signature is checked, 404, 405) carries
//!   `Connection: close`, so polling health means reconnecting each time.
//! - **Per connection:** at most [`ApiOptions::max_requests_per_connection`] requests (the last
//!   response carries `Connection: close`), closed after [`ApiOptions::keep_alive_idle_timeout`]
//!   without a request in progress, and the header read timeout and bounded read buffer as
//!   before.

use std::collections::BTreeMap;
use std::convert::Infallible;
use std::future::Future;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex, PoisonError, Weak};
use std::time::{Duration, Instant};

use hyper::header::{CONNECTION, HeaderValue};
use hyper::server::conn::http1;
use hyper::service::service_fn;
use hyper_util::rt::{TokioIo, TokioTimer};
use tokio::net::TcpListener;
use tokio::sync::{Notify, Semaphore, watch};
use tracing::{debug, info, warn};

use super::{ApiOptions, Runtime};

/// Read buffer cap per connection (request line and headers must fit).
const MAX_BUF_BYTES: usize = 16 * 1024;
/// Pause after a failed `accept` (e.g. out of file descriptors) before trying again.
const ACCEPT_BACKOFF: Duration = Duration::from_millis(50);

/// Serves `runtime` on `listener` until `shutdown` resolves, then stops accepting, lets
/// in-flight requests finish for [`ApiOptions::shutdown_grace`] and returns.
///
/// See the module documentation for the connection budgets and per-connection limits.
///
/// # Errors
///
/// None at the moment; accept errors are logged and retried.
pub async fn serve(
    runtime: Runtime,
    listener: TcpListener,
    shutdown: impl Future<Output = ()>,
) -> std::io::Result<()> {
    let options = runtime.options().clone();
    let max_connections = options.max_connections.max(1);
    let connections = Arc::new(Semaphore::new(max_connections));
    let unauthenticated = Arc::new(Unauthenticated::new(
        options.effective_unauthenticated_connections(),
    ));
    let (stop, stopping) = watch::channel(false);
    let mut next_id: u64 = 0;
    if let Ok(address) = listener.local_addr() {
        info!(%address, "runtime API listening");
    }
    tokio::pin!(shutdown);
    loop {
        let accepted = tokio::select! {
            accepted = listener.accept() => accepted,
            () = &mut shutdown => break,
        };
        let stream = match accepted {
            Ok((stream, _peer)) => stream,
            Err(error) => {
                warn!(%error, "accept failed");
                tokio::time::sleep(ACCEPT_BACKOFF).await;
                continue;
            }
        };
        let permit = match Arc::clone(&connections).try_acquire_owned() {
            Ok(permit) => permit,
            Err(_) => {
                // Full: make room by closing an unauthenticated connection if there is one;
                // otherwise wait for an authenticated connection to finish.
                unauthenticated.evict_one();
                tokio::select! {
                    permit = Arc::clone(&connections).acquire_owned() => match permit {
                        Ok(permit) => permit,
                        Err(_) => break,
                    },
                    () = &mut shutdown => break,
                }
            }
        };
        let _ = stream.set_nodelay(true);
        next_id = next_id.wrapping_add(1);
        let connection = Arc::new(Connection::new(next_id, &unauthenticated));
        unauthenticated.admit(&connection);

        let service_runtime = runtime.clone();
        let service_connection = Arc::clone(&connection);
        let max_requests = options.max_requests_per_connection.max(1);
        let service = service_fn(move |mut request| {
            let runtime = service_runtime.clone();
            let connection = Arc::clone(&service_connection);
            async move {
                let (served, _in_progress) = connection.begin();
                request
                    .extensions_mut()
                    .insert(ConnectionHandle(Arc::clone(&connection)));
                let mut response = runtime.handle(request).await;
                if !connection.is_authenticated() || served >= max_requests {
                    response
                        .headers_mut()
                        .insert(CONNECTION, HeaderValue::from_static("close"));
                }
                Ok::<_, Infallible>(response)
            }
        });
        let mut builder = http1::Builder::new();
        builder
            .timer(TokioTimer::new())
            .header_read_timeout(options.header_read_timeout)
            .max_buf_size(MAX_BUF_BYTES)
            .keep_alive(true);
        let served = builder.serve_connection(TokioIo::new(stream), service);
        let idle_timeout = options.keep_alive_idle_timeout;
        let mut stopping = stopping.clone();
        tokio::spawn(async move {
            tokio::pin!(served);
            let mut closing = false;
            loop {
                tokio::select! {
                    // Errors here are client-side (reset, timeout, malformed request).
                    _ = served.as_mut() => break,
                    () = connection.evicted.notified(), if !closing => {
                        debug!("closing an unauthenticated connection to make room");
                        break;
                    }
                    () = connection.idle(idle_timeout), if !closing => {
                        served.as_mut().graceful_shutdown();
                        closing = true;
                    }
                    _ = stopping.changed(), if !closing => {
                        served.as_mut().graceful_shutdown();
                        closing = true;
                    }
                }
            }
            connection.leave();
            drop(permit);
        });
    }
    drop(listener);
    let _ = stop.send(true);
    info!(
        connections = max_connections.saturating_sub(connections.available_permits()),
        "shutting down: draining in-flight requests"
    );
    let all = u32::try_from(max_connections).unwrap_or(u32::MAX);
    tokio::select! {
        _ = connections.acquire_many(all) => info!("shutdown complete"),
        () = tokio::time::sleep(options.shutdown_grace) => {
            warn!("shutdown grace period elapsed; closing remaining connections");
        }
    }
    Ok(())
}

impl ApiOptions {
    /// [`Self::max_unauthenticated_connections`] as enforced: at least 1, and below
    /// [`Self::max_connections`] whenever that is more than 1.
    #[must_use]
    pub fn effective_unauthenticated_connections(&self) -> usize {
        let total = self.max_connections.max(1);
        self.max_unauthenticated_connections
            .clamp(1, total.saturating_sub(1).max(1))
    }
}

/// The connection a request arrived on, in the request's extensions. The handler calls
/// [`Self::authenticate`] once a request on it has passed signature and nonce checks.
#[derive(Debug, Clone)]
pub(crate) struct ConnectionHandle(Arc<Connection>);

impl ConnectionHandle {
    /// Moves the connection out of the unauthenticated budget and allows keep-alive.
    pub(crate) fn authenticate(&self) {
        if !self.0.authenticated.swap(true, Ordering::AcqRel) {
            self.0.leave();
        }
    }
}

/// Per-connection state shared by the connection task and its requests.
#[derive(Debug)]
struct Connection {
    id: u64,
    authenticated: AtomicBool,
    requests: AtomicUsize,
    in_progress: AtomicUsize,
    last_active: Mutex<Instant>,
    evicted: Notify,
    registry: Weak<Unauthenticated>,
}

impl Connection {
    fn new(id: u64, registry: &Arc<Unauthenticated>) -> Self {
        Self {
            id,
            authenticated: AtomicBool::new(false),
            requests: AtomicUsize::new(0),
            in_progress: AtomicUsize::new(0),
            last_active: Mutex::new(Instant::now()),
            evicted: Notify::new(),
            registry: Arc::downgrade(registry),
        }
    }

    fn is_authenticated(&self) -> bool {
        self.authenticated.load(Ordering::Acquire)
    }

    /// Marks a request in progress until the returned guard drops (with the request future,
    /// also when the client goes away); also returns how many requests this connection has
    /// received, this one included.
    fn begin(self: &Arc<Self>) -> (usize, InProgress) {
        self.in_progress.fetch_add(1, Ordering::AcqRel);
        let count = self.requests.fetch_add(1, Ordering::AcqRel) + 1;
        (count, InProgress(Arc::clone(self)))
    }

    /// Resolves once no request has been in progress for `timeout`.
    async fn idle(&self, timeout: Duration) {
        loop {
            let remaining = if self.in_progress.load(Ordering::Acquire) > 0 {
                timeout
            } else {
                let since = self
                    .last_active
                    .lock()
                    .unwrap_or_else(PoisonError::into_inner)
                    .elapsed();
                match timeout.checked_sub(since) {
                    Some(remaining) if !remaining.is_zero() => remaining,
                    _ => return,
                }
            };
            tokio::time::sleep(remaining).await;
        }
    }

    /// Leaves the unauthenticated budget (if still in it).
    fn leave(&self) {
        if let Some(registry) = self.registry.upgrade() {
            registry.remove(self.id);
        }
    }
}

struct InProgress(Arc<Connection>);

impl Drop for InProgress {
    fn drop(&mut self) {
        *self
            .0
            .last_active
            .lock()
            .unwrap_or_else(PoisonError::into_inner) = Instant::now();
        self.0.in_progress.fetch_sub(1, Ordering::AcqRel);
    }
}

/// Unauthenticated connections by accept order (oldest first).
#[derive(Debug)]
struct Unauthenticated {
    limit: usize,
    connections: Mutex<BTreeMap<u64, Arc<Connection>>>,
}

impl Unauthenticated {
    fn new(limit: usize) -> Self {
        Self {
            limit: limit.max(1),
            connections: Mutex::new(BTreeMap::new()),
        }
    }

    /// Adds a new connection, closing the oldest one first when the budget is full.
    fn admit(&self, connection: &Arc<Connection>) {
        let mut connections = self.lock();
        if connections.len() >= self.limit {
            evict(&mut connections);
        }
        connections.insert(connection.id, Arc::clone(connection));
    }

    /// Closes one unauthenticated connection, if any.
    fn evict_one(&self) {
        evict(&mut self.lock());
    }

    fn remove(&self, id: u64) {
        self.lock().remove(&id);
    }

    fn lock(&self) -> std::sync::MutexGuard<'_, BTreeMap<u64, Arc<Connection>>> {
        self.connections
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
    }
}

/// Removes and signals the oldest connection without a request in progress, else the oldest.
fn evict(connections: &mut BTreeMap<u64, Arc<Connection>>) {
    let victim = connections
        .iter()
        .find(|(_, c)| c.in_progress.load(Ordering::Acquire) == 0)
        .or_else(|| connections.iter().next())
        .map(|(id, _)| *id);
    if let Some(connection) = victim.and_then(|id| connections.remove(&id)) {
        connection.evicted.notify_one();
    }
}
