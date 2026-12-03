//! HTTP/1.1 accept loop with bounded connections, timeouts and graceful shutdown.

use std::convert::Infallible;
use std::future::Future;
use std::sync::Arc;
use std::time::Duration;

use hyper::server::conn::http1;
use hyper::service::service_fn;
use hyper_util::rt::{TokioIo, TokioTimer};
use hyper_util::server::graceful::GracefulShutdown;
use tokio::net::TcpListener;
use tokio::sync::Semaphore;
use tracing::{info, warn};

use super::Runtime;

/// Read buffer cap per connection (request line and headers must fit).
const MAX_BUF_BYTES: usize = 16 * 1024;
/// Pause after a failed `accept` (e.g. out of file descriptors) before trying again.
const ACCEPT_BACKOFF: Duration = Duration::from_millis(50);

/// Serves `runtime` on `listener` until `shutdown` resolves, then stops accepting, lets
/// in-flight requests finish for [`ApiOptions::shutdown_grace`](super::ApiOptions) and returns.
///
/// At most [`ApiOptions::max_connections`](super::ApiOptions) connections are served at once;
/// further ones wait in the listen backlog. Each connection has a header read timeout (which
/// also closes idle keep-alive connections) and a bounded read buffer.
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
    let graceful = GracefulShutdown::new();
    let connections = Arc::new(Semaphore::new(options.max_connections.max(1)));
    if let Ok(address) = listener.local_addr() {
        info!(%address, "runtime API listening");
    }
    tokio::pin!(shutdown);
    loop {
        let permit = tokio::select! {
            permit = Arc::clone(&connections).acquire_owned() => match permit {
                Ok(permit) => permit,
                Err(_) => break,
            },
            () = &mut shutdown => break,
        };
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
        let _ = stream.set_nodelay(true);
        let service_runtime = runtime.clone();
        let service = service_fn(move |request| {
            let runtime = service_runtime.clone();
            async move { Ok::<_, Infallible>(runtime.handle(request).await) }
        });
        let mut builder = http1::Builder::new();
        builder
            .timer(TokioTimer::new())
            .header_read_timeout(options.header_read_timeout)
            .max_buf_size(MAX_BUF_BYTES)
            .keep_alive(true);
        let connection = graceful.watch(builder.serve_connection(TokioIo::new(stream), service));
        tokio::spawn(async move {
            // Errors here are client-side (reset, timeout, malformed request): nothing to do.
            let _ = connection.await;
            drop(permit);
        });
    }
    drop(listener);
    info!(
        connections = graceful.count(),
        "shutting down: draining in-flight requests"
    );
    tokio::select! {
        () = graceful.shutdown() => info!("shutdown complete"),
        () = tokio::time::sleep(options.shutdown_grace) => {
            warn!("shutdown grace period elapsed; closing remaining connections");
        }
    }
    Ok(())
}
