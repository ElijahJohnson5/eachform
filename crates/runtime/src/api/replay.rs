//! Bounded nonce cache for replay protection.
//!
//! A signed request is accepted only within
//! [`MAX_CLOCK_SKEW_MS`](adaptive_protocol::signing::MAX_CLOCK_SKEW_MS) (30 s) of its timestamp,
//! so a nonce is remembered for [`NONCE_RETENTION_MS`] (60 s, the whole acceptance window) after
//! it was first seen; later the timestamp check alone rejects a replay. Nonces are recorded only after a valid
//! signature. When the cache is full of unexpired entries, new requests are refused with 503
//! (fail closed) rather than evicting a nonce that could still be replayed.

use std::cmp::Reverse;
use std::collections::{BinaryHeap, HashSet};

/// How long a nonce is remembered after it was first seen.
pub const NONCE_RETENTION_MS: u64 = 60_000;

/// Default capacity: 100k nonces ≈ 1,600 signed requests per second sustained over a 60 s window.
pub const DEFAULT_CAPACITY: usize = 100_000;

/// Outcome of [`ReplayCache::check_and_insert`].
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum NonceCheck {
    /// First use; now remembered.
    Fresh,
    /// Seen before within its validity window.
    Replayed,
    /// The cache is full of unexpired nonces; the request is refused.
    Full,
}

/// Nonces seen within the skew window, keyed by key id and nonce.
#[derive(Debug)]
pub struct ReplayCache {
    capacity: usize,
    seen: HashSet<(String, String)>,
    expiry: BinaryHeap<Reverse<(u64, String, String)>>,
}

impl ReplayCache {
    /// A cache holding at most `capacity` unexpired nonces.
    #[must_use]
    pub fn new(capacity: usize) -> Self {
        Self {
            capacity: capacity.max(1),
            seen: HashSet::new(),
            expiry: BinaryHeap::new(),
        }
    }

    /// Records `nonce` for `key_id` until `expires_at_ms` (Unix ms), unless already present.
    /// Entries whose expiry is at or before `now_ms` are dropped first.
    pub fn check_and_insert(
        &mut self,
        key_id: &str,
        nonce: &str,
        expires_at_ms: u64,
        now_ms: u64,
    ) -> NonceCheck {
        while let Some(Reverse((expires, _, _))) = self.expiry.peek() {
            if *expires > now_ms {
                break;
            }
            if let Some(Reverse((_, key, value))) = self.expiry.pop() {
                self.seen.remove(&(key, value));
            }
        }
        let entry = (key_id.to_owned(), nonce.to_owned());
        if self.seen.contains(&entry) {
            return NonceCheck::Replayed;
        }
        if self.seen.len() >= self.capacity {
            return NonceCheck::Full;
        }
        self.expiry
            .push(Reverse((expires_at_ms, entry.0.clone(), entry.1.clone())));
        self.seen.insert(entry);
        NonceCheck::Fresh
    }

    /// Unexpired nonces currently remembered.
    #[must_use]
    pub fn len(&self) -> usize {
        self.seen.len()
    }

    /// Whether no nonce is remembered.
    #[must_use]
    pub fn is_empty(&self) -> bool {
        self.seen.is_empty()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rejects_replays_until_expiry() {
        let mut cache = ReplayCache::new(10);
        assert_eq!(cache.check_and_insert("k", "n1", 100, 0), NonceCheck::Fresh);
        assert_eq!(
            cache.check_and_insert("k", "n1", 100, 50),
            NonceCheck::Replayed
        );
        assert_eq!(
            cache.check_and_insert("k2", "n1", 100, 50),
            NonceCheck::Fresh
        );
        assert_eq!(
            cache.check_and_insert("k", "n1", 200, 100),
            NonceCheck::Fresh
        );
    }

    #[test]
    fn full_cache_fails_closed_then_recovers() {
        let mut cache = ReplayCache::new(2);
        assert_eq!(cache.check_and_insert("k", "a", 100, 0), NonceCheck::Fresh);
        assert_eq!(cache.check_and_insert("k", "b", 50, 0), NonceCheck::Fresh);
        assert_eq!(cache.check_and_insert("k", "c", 100, 0), NonceCheck::Full);
        assert_eq!(
            cache.check_and_insert("k", "a", 100, 0),
            NonceCheck::Replayed
        );
        assert_eq!(cache.check_and_insert("k", "c", 100, 50), NonceCheck::Fresh);
        assert_eq!(cache.len(), 2);
    }
}
