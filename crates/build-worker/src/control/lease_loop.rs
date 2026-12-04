//! The lease loop: one build at a time with a heartbeat, uploads and completion with retries
//! and backoff, logging and shutdown on signals.

use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Duration;

use eachform_protocol::BuildCompleteRequest;
use hyper::body::Bytes;
use tokio::sync::watch;
use tracing::{info, warn};

use super::client::{Client, ClientError};
use super::{Job, Lease, LoopConfig, Runner};
use crate::pipeline::Builder;
use crate::report;
use crate::report::Outcome;

/// The `complete` body (`build-complete-request`).
pub type Completion = BuildCompleteRequest;

/// Default [`LoopConfig::drain_timeout`].
pub const DEFAULT_DRAIN_TIMEOUT: Duration = Duration::from_secs(20);

/// Shutdown requests: stop leasing, then also cancel the running build.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
pub enum Shutdown {
    /// Keep going.
    Running,
    /// Finish the current build, then stop.
    Drain,
    /// Cancel the current build and stop.
    Now,
}

/// What happened to one leased build.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Processed {
    /// Completed with this outcome.
    Completed(Outcome),
    /// The lease was lost; nothing was completed.
    LeaseLost,
    /// Cancelled by shutdown; nothing was completed.
    Cancelled,
    /// The build environment failed; left for the lease to expire.
    Abandoned,
    /// Uploading or completing failed after every retry.
    Failed(String),
}

/// The lease loop. Returns when `shutdown` leaves [`Shutdown::Running`] and no build is running
/// (or the current one was cancelled). `on_processed` sees every leased build's fate (tests).
pub async fn run_loop<R: Runner>(
    runner: Arc<R>,
    client: Client,
    config: LoopConfig,
    mut shutdown: watch::Receiver<Shutdown>,
    on_processed: impl Fn(&str, &Processed) + Send + Sync,
) {
    let mut backoff = Backoff::new(config.max_backoff);
    loop {
        if *shutdown.borrow() != Shutdown::Running {
            return;
        }
        let leased = tokio::select! {
            leased = client.lease(&config.worker_id) => leased,
            _ = shutdown.changed() => continue,
        };
        let pause = match leased {
            Ok(Some(lease)) => {
                backoff.reset();
                let id = lease.build_run_id.clone();
                info!(build_run_id = %id, attempt = lease.attempt, feature = %lease.feature, "leased a build");
                let processed =
                    Box::pin(process(&runner, &client, &config, lease, shutdown.clone())).await;
                info!(build_run_id = %id, result = ?processed, "build processed");
                on_processed(&id, &processed);
                Duration::ZERO
            }
            Ok(None) => {
                backoff.reset();
                config.poll_interval
            }
            Err(error) => {
                let pause = backoff.next();
                warn!(%error, retry_in_ms = pause.as_millis(), "lease request failed");
                pause
            }
        };
        if !pause.is_zero() {
            tokio::select! {
                () = tokio::time::sleep(pause) => {}
                _ = shutdown.changed() => {}
            }
        }
    }
}

/// Builds one leased job, heartbeating meanwhile, then uploads and completes.
async fn process<R: Runner>(
    runner: &Arc<R>,
    client: &Client,
    config: &LoopConfig,
    lease: Lease,
    mut shutdown: watch::Receiver<Shutdown>,
) -> Processed {
    let id = lease.build_run_id.clone();
    let token = lease.lease_token.clone();
    let cancel = Arc::new(AtomicBool::new(false));
    let lost = Arc::new(AtomicBool::new(false));

    // Heartbeats until stopped; a 409 marks the lease lost and cancels the build.
    let (stop_heartbeat, mut stopped) = watch::channel(false);
    let heartbeat = {
        let (client, id, token) = (client.clone(), id.clone(), token.clone());
        let (cancel, lost) = (Arc::clone(&cancel), Arc::clone(&lost));
        let interval = config.heartbeat_interval;
        tokio::spawn(async move {
            loop {
                tokio::select! {
                    () = tokio::time::sleep(interval) => {}
                    _ = stopped.changed() => return,
                }
                match client.heartbeat(&id, &token).await {
                    Ok(true) => {}
                    Ok(false) => {
                        warn!(build_run_id = %id, "lease lost; cancelling the build");
                        lost.store(true, Ordering::SeqCst);
                        cancel.store(true, Ordering::SeqCst);
                        return;
                    }
                    Err(error) => warn!(build_run_id = %id, %error, "heartbeat failed"),
                }
            }
        })
    };

    let job = Job::from_lease(&lease);
    let build = {
        let (runner, cancel) = (Arc::clone(runner), Arc::clone(&cancel));
        tokio::task::spawn_blocking(move || runner.run(&job, &cancel))
    };
    tokio::pin!(build);
    let result = loop {
        tokio::select! {
            result = &mut build => break result,
            changed = shutdown.changed() => {
                if changed.is_err() || *shutdown.borrow() == Shutdown::Now {
                    cancel.store(true, Ordering::SeqCst);
                }
            }
        }
    };
    let finish = |processed: Processed| {
        let _ignored = stop_heartbeat.send(true);
        processed
    };
    let Ok(result) = result else {
        heartbeat.abort();
        return finish(Processed::Failed("the build task panicked".into()));
    };
    if lost.load(Ordering::SeqCst) {
        return finish(Processed::LeaseLost);
    }
    if cancel.load(Ordering::SeqCst) {
        return finish(Processed::Cancelled);
    }
    if result.retryable {
        return finish(Processed::Abandoned);
    }

    // Blobs first (the server checks the descriptor's blobs at completion), then complete.
    let mut blobs: Vec<(String, Bytes)> = vec![(
        eachform_protocol::digest_bytes(&result.report_json)
            .as_str()
            .to_owned(),
        Bytes::from(result.report_json.clone()),
    )];
    if let Some(artifact) = &result.artifact {
        for bytes in artifact.files.values() {
            blobs.push((
                eachform_protocol::digest_bytes(bytes).as_str().to_owned(),
                Bytes::from(bytes.clone()),
            ));
        }
    }
    blobs.sort_by(|a, b| a.0.cmp(&b.0));
    blobs.dedup_by(|a, b| a.0 == b.0);
    for (digest, bytes) in blobs {
        let uploaded = retry(config, || {
            client.put_blob(&id, &token, &digest, bytes.clone())
        })
        .await;
        if let Err(error) = uploaded {
            return finish(Processed::Failed(format!(
                "uploading blob {digest}: {error}"
            )));
        }
    }
    let completion = Completion {
        lease_token: token,
        outcome: result.report.outcome,
        descriptor: result
            .artifact
            .as_ref()
            .map(|artifact| artifact.descriptor.clone()),
        report: report::blob_ref(&result.report_json),
    };
    match retry(config, || client.complete(&id, &completion)).await {
        Ok(true) => finish(Processed::Completed(result.report.outcome)),
        Ok(false) => finish(Processed::LeaseLost),
        Err(error) => finish(Processed::Failed(format!("completing: {error}"))),
    }
}

/// Retries `op` on retryable errors with exponential backoff, at most `max_attempts` times.
async fn retry<T, F, Fut>(config: &LoopConfig, mut op: F) -> Result<T, ClientError>
where
    F: FnMut() -> Fut,
    Fut: Future<Output = Result<T, ClientError>>,
{
    let mut backoff = Backoff::new(config.max_backoff);
    let mut attempt = 1;
    loop {
        match op().await {
            Err(error) if error.retryable() && attempt < config.max_attempts => {
                let pause = backoff.next();
                warn!(%error, attempt, retry_in_ms = pause.as_millis(), "control-plane request failed; retrying");
                tokio::time::sleep(pause).await;
                attempt += 1;
            }
            other => return other,
        }
    }
}

/// Exponential backoff from 250 ms, doubling up to a cap, with ±25 % jitter.
#[derive(Debug)]
struct Backoff {
    next: Duration,
    max: Duration,
}

impl Backoff {
    const START: Duration = Duration::from_millis(250);

    fn new(max: Duration) -> Self {
        Self {
            next: Self::START,
            max,
        }
    }

    fn reset(&mut self) {
        self.next = Self::START;
    }

    fn next(&mut self) -> Duration {
        let base = self.next.min(self.max);
        self.next = (self.next * 2).min(self.max);
        let jitter = crate::sandbox::random_hex(1)
            .ok()
            .and_then(|hex| u8::from_str_radix(&hex, 16).ok())
            .unwrap_or(128);
        // 0.75 .. 1.25 of the base.
        base.mul_f64(0.75 + f64::from(jitter) / 510.0)
    }
}

/// Structured logs on stderr (`EACHFORM_BUILD_WORKER_LOG`, default `info`).
pub fn init_logging() {
    let level = match std::env::var("EACHFORM_BUILD_WORKER_LOG").as_deref() {
        Ok("error") => tracing::Level::ERROR,
        Ok("warn") => tracing::Level::WARN,
        Ok("debug") => tracing::Level::DEBUG,
        Ok("trace") => tracing::Level::TRACE,
        _ => tracing::Level::INFO,
    };
    let _ignored = tracing_subscriber::fmt()
        .with_max_level(level)
        .with_writer(std::io::stderr)
        .try_init();
}

/// Turns shutdown signals into [`Shutdown`] levels: the first signal drains, and the drain ends
/// (the running build is cancelled) at the next signal or after `drain_timeout`, whichever comes
/// first. The drain is bounded because a build may take minutes while an orchestrator's stop
/// grace period is often shorter, and a SIGKILLed worker cannot clean up (P3X-2).
pub async fn drive_shutdown<S, F>(
    mut next_signal: S,
    shutdown: watch::Sender<Shutdown>,
    drain_timeout: Duration,
) where
    S: FnMut() -> F,
    F: Future<Output = std::io::Result<()>>,
{
    if next_signal().await.is_err() {
        return;
    }
    info!(
        drain_secs = drain_timeout.as_secs(),
        "shutting down after the current build (signal again to cancel it)"
    );
    if shutdown.send(Shutdown::Drain).is_err() {
        return;
    }
    tokio::select! {
        _ = next_signal() => info!("cancelling the current build"),
        () = tokio::time::sleep(drain_timeout) => {
            info!("drain period over; cancelling the current build");
        }
    }
    let _ignored = shutdown.send(Shutdown::Now);
}

/// Logs how many leftover build containers the start-up sweep removed.
pub fn log_swept(removed: usize) {
    warn!(
        removed,
        "removed build containers a previous run of this worker left behind"
    );
}

/// Runs the lease loop until SIGINT/SIGTERM (first: drain for at most
/// [`LoopConfig::drain_timeout`], then or on a second signal: cancel the running build).
///
/// # Errors
///
/// The async runtime, the signal handlers or the HTTP client cannot be set up.
pub fn run_until_signalled(builder: Builder, config: LoopConfig) -> Result<(), String> {
    let runtime = tokio::runtime::Builder::new_multi_thread()
        .enable_all()
        .build()
        .map_err(|e| format!("async runtime: {e}"))?;
    runtime.block_on(async move {
        let client = Client::new(&config)?;
        let (shutdown, receiver) = watch::channel(Shutdown::Running);
        let signals = tokio::spawn(drive_shutdown(
            wait_for_signal,
            shutdown,
            config.drain_timeout,
        ));
        info!(worker_id = %config.worker_id, "build worker started");
        run_loop(Arc::new(builder), client, config, receiver, |_, _| {}).await;
        signals.abort();
        info!("build worker stopped");
        Ok(())
    })
}

#[cfg(unix)]
async fn wait_for_signal() -> std::io::Result<()> {
    use tokio::signal::unix::{SignalKind, signal};
    let mut terminate = signal(SignalKind::terminate())?;
    tokio::select! {
        result = tokio::signal::ctrl_c() => result,
        _ = terminate.recv() => Ok(()),
    }
}

#[cfg(not(unix))]
async fn wait_for_signal() -> std::io::Result<()> {
    tokio::signal::ctrl_c().await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ids_and_backoff() {
        let mut backoff = Backoff::new(Duration::from_secs(1));
        let pauses: Vec<_> = (0..6).map(|_| backoff.next()).collect();
        assert!(pauses[0] >= Duration::from_millis(187) && pauses[0] <= Duration::from_millis(313));
        assert!(pauses[5] <= Duration::from_millis(1250));
    }
}
