//! Signal handling of the `eachform-runtime` binary.
//!
//! The handlers are installed when [`shutdown`] and [`hangup`] are called, not when a future is
//! first polled. `serve` calls them before it binds the listener, so once the runtime answers a
//! health check, `SIGTERM`, `SIGINT` and `SIGHUP` reach these handlers. Before, the `SIGTERM`
//! handler was installed by the accept loop's first poll of the shutdown future and the `SIGHUP`
//! handler by the reload task's first poll. On a loaded machine both can come after the listener
//! already serves health, and a signal in that window met the default action, which kills the
//! process: `SIGTERM` skipped the drain, `SIGHUP` killed instead of reloading.
//!
//! A signal that arrives before these calls (while the installation loads) still gets the default
//! action: the process has served nothing yet.

use tracing::{info, warn};

/// Installed `SIGTERM` and `SIGINT` handlers. [`Self::recv`] resolves on the first of them, also
/// when it arrived before `recv` was first polled.
#[derive(Debug)]
pub(crate) struct Shutdown {
    #[cfg(unix)]
    signals: Option<(tokio::signal::unix::Signal, tokio::signal::unix::Signal)>,
}

/// Installs the `SIGTERM` and `SIGINT` handlers now (Ctrl-C on other platforms). Must run inside
/// a Tokio runtime with its signal driver enabled.
pub(crate) fn shutdown() -> Shutdown {
    #[cfg(unix)]
    {
        use tokio::signal::unix::{SignalKind, signal};
        match (
            signal(SignalKind::terminate()),
            signal(SignalKind::interrupt()),
        ) {
            (Ok(term), Ok(int)) => Shutdown {
                signals: Some((term, int)),
            },
            _ => {
                warn!("cannot install signal handlers; stopping on Ctrl-C only");
                Shutdown { signals: None }
            }
        }
    }
    #[cfg(not(unix))]
    Shutdown {}
}

impl Shutdown {
    /// Resolves on `SIGTERM` or `SIGINT` (Ctrl-C elsewhere).
    pub(crate) async fn recv(self) {
        #[cfg(unix)]
        if let Some((mut term, mut int)) = self.signals {
            tokio::select! {
                _ = term.recv() => info!("SIGTERM received"),
                _ = int.recv() => info!("SIGINT received"),
            }
            return;
        }
        let _ = tokio::signal::ctrl_c().await;
    }
}

/// The installed `SIGHUP` handler.
#[cfg(unix)]
pub(crate) type Hangup = tokio::signal::unix::Signal;

/// Installs the `SIGHUP` handler now; `None` (logged) if that fails. Must run inside a Tokio
/// runtime with its signal driver enabled.
#[cfg(unix)]
pub(crate) fn hangup() -> Option<Hangup> {
    use tokio::signal::unix::{SignalKind, signal};
    match signal(SignalKind::hangup()) {
        Ok(hangup) => Some(hangup),
        Err(error) => {
            warn!(%error, "cannot install the SIGHUP handler; reload is unavailable");
            None
        }
    }
}

#[cfg(all(test, unix))]
mod tests {
    #![allow(
        clippy::expect_used,
        reason = "test helpers; clippy.toml's allow-*-in-tests only covers #[test] fns"
    )]

    use std::process::Command;
    use std::time::Duration;

    use super::{hangup, shutdown};

    /// Generous: a signal handled at all is handled within milliseconds; this only stops a hang.
    const NOT_HUNG: Duration = Duration::from_secs(30);

    /// Sends `signal` to this test process and returns once it was sent.
    fn raise(signal: &str) {
        let status = Command::new("kill")
            .arg(format!("-{signal}"))
            .arg(std::process::id().to_string())
            .status()
            .expect("kill");
        assert!(status.success(), "kill -{signal}: {status}");
    }

    fn runtime() -> tokio::runtime::Runtime {
        tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .expect("tokio runtime")
    }

    /// The handler exists as soon as `shutdown()` returns: a SIGTERM sent before the future is
    /// ever polled is delivered to it. Installed lazily (on first poll), the default action
    /// would kill this test process instead.
    #[test]
    fn a_sigterm_before_the_first_poll_is_received() {
        runtime().block_on(async {
            let shutdown = shutdown();
            raise("TERM");
            tokio::time::timeout(NOT_HUNG, shutdown.recv())
                .await
                .expect("SIGTERM not received");
        });
    }

    /// As above for SIGHUP, whose default action also kills the process.
    #[test]
    fn a_sighup_before_the_first_poll_is_received() {
        runtime().block_on(async {
            let mut hangup = hangup().expect("SIGHUP handler");
            raise("HUP");
            let received = tokio::time::timeout(NOT_HUNG, hangup.recv())
                .await
                .expect("SIGHUP not received");
            assert!(received.is_some());
        });
    }
}
