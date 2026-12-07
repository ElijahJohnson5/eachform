//! Cancelling a guard evaluation (the TS SDK's `signal`): the host cancels when the operation
//! the guard protects is abandoned (the client went away, a surrounding deadline passed). The
//! decision is then `unavailable` / `cancelled`, which blocks like any other.

use std::fmt;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};

use tokio::sync::Notify;

#[derive(Default)]
struct State {
    cancelled: AtomicBool,
    notify: Notify,
}

/// A cancellation flag shared by the host and the guard calls it is passed to (a cheap
/// `Clone`). Once cancelled it stays cancelled.
#[derive(Clone, Default)]
pub struct Cancellation {
    state: Arc<State>,
}

impl fmt::Debug for Cancellation {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("Cancellation")
            .field("cancelled", &self.is_cancelled())
            .finish()
    }
}

impl Cancellation {
    /// A flag that is not cancelled.
    #[must_use]
    pub fn new() -> Self {
        Self::default()
    }

    /// Cancels every call this flag was passed to.
    pub fn cancel(&self) {
        self.state.cancelled.store(true, Ordering::SeqCst);
        self.state.notify.notify_waiters();
    }

    /// Whether [`Cancellation::cancel`] was called.
    #[must_use]
    pub fn is_cancelled(&self) -> bool {
        self.state.cancelled.load(Ordering::SeqCst)
    }

    /// Resolves once cancelled.
    pub(crate) async fn cancelled(&self) {
        loop {
            // Created before the check, so a cancel in between still wakes it.
            let notified = self.state.notify.notified();
            if self.is_cancelled() {
                return;
            }
            notified.await;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn wakes_a_waiting_call() {
        let flag = Cancellation::new();
        let waiter = flag.clone();
        let task = tokio::spawn(async move { waiter.cancelled().await });
        tokio::task::yield_now().await;
        flag.cancel();
        assert!(task.await.is_ok());
        assert!(flag.is_cancelled());
    }
}
