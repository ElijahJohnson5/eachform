//! Bounded admission: at most `max_concurrent` guest executions run at once per engine.
//!
//! Oversubscribing CPUs turns wall-clock deadlines into load-dependent outcomes, so excess
//! evaluations queue instead. Time spent queued counts against the evaluation's deadline.

use std::sync::{Condvar, Mutex, PoisonError};
use std::time::{Duration, Instant};

use super::state::CancelToken;

/// How often a queued evaluation re-checks its cancellation token.
const CANCEL_POLL: Duration = Duration::from_millis(5);

#[derive(Debug)]
pub(crate) struct Admission {
    free: Mutex<usize>,
    released: Condvar,
}

/// Why admission failed.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Refused {
    Deadline,
    Cancelled,
}

impl Admission {
    pub(crate) fn new(permits: usize) -> Self {
        Self {
            free: Mutex::new(permits.max(1)),
            released: Condvar::new(),
        }
    }

    /// Waits for a permit until `deadline`.
    pub(crate) fn acquire(
        &self,
        deadline: Instant,
        cancel: &CancelToken,
    ) -> Result<Permit<'_>, Refused> {
        let mut free = self.free.lock().unwrap_or_else(PoisonError::into_inner);
        loop {
            if cancel.is_cancelled() {
                return Err(Refused::Cancelled);
            }
            if *free > 0 {
                *free -= 1;
                return Ok(Permit { admission: self });
            }
            let now = Instant::now();
            if now >= deadline {
                return Err(Refused::Deadline);
            }
            let wait = (deadline - now).min(CANCEL_POLL);
            free = self
                .released
                .wait_timeout(free, wait)
                .unwrap_or_else(PoisonError::into_inner)
                .0;
        }
    }
}

/// Returned to the pool on drop.
#[derive(Debug)]
pub(crate) struct Permit<'a> {
    admission: &'a Admission,
}

impl Drop for Permit<'_> {
    fn drop(&mut self) {
        *self
            .admission
            .free
            .lock()
            .unwrap_or_else(PoisonError::into_inner) += 1;
        self.admission.released.notify_one();
    }
}
