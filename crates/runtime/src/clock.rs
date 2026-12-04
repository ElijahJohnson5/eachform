//! Wall-clock time for lease and certificate decisions (managed mode, ADR-0008).
//!
//! Everything that compares a time against a snapshot's `notAfter` or a key certificate's
//! validity asks a [`Clock`], so tests can move time explicitly ([`ManualClock`]) instead of
//! sleeping. Request authentication (`api::auth`) keeps using the system clock: its window is
//! the protocol's ±30 s and the SDK signs with real time.
//!
//! The wall clock can step backwards (NTP corrections, VM clock drift). Lease expiry is therefore
//! one-way per generation: once a generation is seen at or past its `notAfter`, it stays expired
//! even if a later reading is earlier (`api::Active`). Only a newly verified generation serves.

use std::fmt;
use std::sync::Arc;
use std::sync::atomic::{AtomicI64, Ordering};

use eachform_protocol::utc::{UnixSeconds, now_unix_seconds};

/// A source of Unix time in seconds.
pub trait Clock: Send + Sync + fmt::Debug {
    /// The current time.
    fn now(&self) -> UnixSeconds;
}

/// The system clock.
#[derive(Debug, Clone, Copy, Default)]
pub struct SystemClock;

impl Clock for SystemClock {
    fn now(&self) -> UnixSeconds {
        now_unix_seconds()
    }
}

/// A clock that only moves when told to (tests). Clones share the same time.
#[derive(Debug, Clone)]
pub struct ManualClock(Arc<AtomicI64>);

impl ManualClock {
    /// A clock stopped at `now`.
    #[must_use]
    pub fn new(now: UnixSeconds) -> Self {
        Self(Arc::new(AtomicI64::new(now)))
    }

    /// Sets the time.
    pub fn set(&self, now: UnixSeconds) {
        self.0.store(now, Ordering::SeqCst);
    }

    /// Moves the time forward by `seconds`.
    pub fn advance(&self, seconds: i64) {
        self.0.fetch_add(seconds, Ordering::SeqCst);
    }
}

impl Clock for ManualClock {
    fn now(&self) -> UnixSeconds {
        self.0.load(Ordering::SeqCst)
    }
}

/// The default shared clock.
#[must_use]
pub fn system() -> Arc<dyn Clock> {
    Arc::new(SystemClock)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn manual_clock_moves_only_when_told() {
        let clock = ManualClock::new(100);
        let shared = clock.clone();
        assert_eq!(shared.now(), 100);
        clock.advance(5);
        assert_eq!(shared.now(), 105);
        clock.set(7);
        assert_eq!(shared.now(), 7);
        assert!(SystemClock.now() > 1_700_000_000);
    }
}
