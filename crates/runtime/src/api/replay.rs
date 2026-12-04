//! Bounded nonce cache for replay protection, partitioned by key id and tenant.
//!
//! A signed request is accepted only while its timestamp is within the clock skew of the
//! runtime's clock (`|timestamp − now| ≤ skew`, inclusive). Its nonce is therefore remembered
//! until **`timestamp + skew`**, the last millisecond at which the timestamp check alone would
//! still accept it, and dropped only once that expiry is strictly in the past (WP-P1R
//! finding 7: the window is exact, with no off-by-one at its edge). That is at most
//! [`NONCE_RETENTION_MS`] (2 × skew, for a timestamp a full skew ahead) and about one skew on
//! average, half of what retention from first sight needed.
//!
//! Nonces are recorded only after a valid signature, so unauthenticated traffic cannot fill the
//! cache. When a partition is full of unexpired nonces, new requests in it are refused with 503
//! (fail closed) rather than evicting a nonce that could still be replayed. Partitions (WP-P1R
//! finding 5):
//!
//! - **Per key id**, at most `per_key` nonces: one key's traffic (for example a second host, or
//!   a key being rotated out) cannot exhaust another key's protection, and the total memory is
//!   bounded by the number of configured keys.
//! - **Per tenant within a key**, at most `per_tenant` nonces. The nonce check runs before the
//!   body is decoded, so the tenant comes from a minimal probe of the signed body (`appId` and
//!   `tenantId` of `context`); a body the probe cannot attribute shares one unattributed
//!   partition per key. A replay is the same signed bytes, so it always lands in the partition of
//!   the original. Signed traffic on behalf of one tenant (for example a user hammering the host's
//!   slot route) fills only that tenant's partition, and other tenants keep being served until
//!   `per_key / per_tenant` tenants are saturated at once.
//!
//! The same nonce under another key id, or with another body (which needs a new signature, so
//! only the key holder can make it), is a different request.

use std::cmp::Reverse;
use std::collections::{BinaryHeap, HashMap, HashSet};
use std::sync::Arc;

use std::time::Duration;

use eachform_protocol::signing::MAX_CLOCK_SKEW_MS;
use serde::Deserialize;

/// The longest a nonce is remembered: a timestamp a full skew ahead of the runtime's clock is
/// kept until `timestamp + skew`, two skews after it was first seen.
pub const NONCE_RETENTION_MS: u64 = 2 * MAX_CLOCK_SKEW_MS;

/// Default nonces per key id and tenant: 25k ≈ 800 signed requests per second for one tenant
/// sustained, with the default 30 s skew (an average retention of about one skew).
pub const DEFAULT_CAPACITY: usize = 25_000;

/// Default nonces per key id across all tenants: 200k ≈ 6,600 signed requests per second
/// sustained (about 30 MB at worst).
pub const DEFAULT_KEY_CAPACITY: usize = 200_000;

/// Outcome of [`ReplayCache::check_and_insert`].
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum NonceCheck {
    /// First use; now remembered.
    Fresh,
    /// Seen before within its validity window.
    Replayed,
    /// The tenant's partition is full of unexpired nonces; the request is refused.
    Full,
    /// The key's partition is full of unexpired nonces; the request is refused.
    KeyFull,
}

type Tenant = Option<Arc<str>>;

/// Nonces seen within their validity window, by key id, then tenant.
#[derive(Debug)]
pub struct ReplayCache {
    per_tenant: usize,
    per_key: usize,
    keys: HashMap<Box<str>, KeyNonces>,
}

#[derive(Debug, Default)]
struct KeyNonces {
    len: usize,
    tenants: HashMap<Tenant, HashSet<Box<str>>>,
    expiry: BinaryHeap<Reverse<(u64, Tenant, Box<str>)>>,
}

impl KeyNonces {
    /// Drops every entry whose expiry is strictly before `now_ms`.
    fn purge(&mut self, now_ms: u64) {
        while let Some(Reverse((expires, _, _))) = self.expiry.peek() {
            if *expires >= now_ms {
                break;
            }
            let Some(Reverse((_, tenant, nonce))) = self.expiry.pop() else {
                break;
            };
            if let Some(nonces) = self.tenants.get_mut(&tenant) {
                if nonces.remove(&nonce) {
                    self.len -= 1;
                }
                if nonces.is_empty() {
                    self.tenants.remove(&tenant);
                }
            }
        }
    }
}

impl ReplayCache {
    /// A cache holding at most `capacity` unexpired nonces per key id (and per tenant).
    #[must_use]
    pub fn new(capacity: usize) -> Self {
        Self::with_limits(capacity, capacity)
    }

    /// A cache holding at most `per_tenant` unexpired nonces per key id and tenant, and
    /// `per_key` per key id (raised to `per_tenant` if lower). Both at least 1.
    #[must_use]
    pub fn with_limits(per_tenant: usize, per_key: usize) -> Self {
        let per_tenant = per_tenant.max(1);
        Self {
            per_tenant,
            per_key: per_key.max(per_tenant),
            keys: HashMap::new(),
        }
    }

    /// [`Self::check_and_insert_for`] in the unattributed partition of `key_id`.
    pub fn check_and_insert(
        &mut self,
        key_id: &str,
        nonce: &str,
        expires_at_ms: u64,
        now_ms: u64,
    ) -> NonceCheck {
        self.check_and_insert_for(key_id, None, nonce, expires_at_ms, now_ms)
    }

    /// Records `nonce` for `key_id` and `tenant` until `expires_at_ms` (Unix ms, inclusive),
    /// unless already present. Entries whose expiry is strictly before `now_ms` are dropped
    /// first, under every key.
    pub fn check_and_insert_for(
        &mut self,
        key_id: &str,
        tenant: Option<&str>,
        nonce: &str,
        expires_at_ms: u64,
        now_ms: u64,
    ) -> NonceCheck {
        self.keys.retain(|_, key| {
            key.purge(now_ms);
            key.len > 0
        });
        let per_tenant = self.per_tenant;
        let per_key = self.per_key;
        let key = self.keys.entry(Box::from(key_id)).or_default();
        let tenant: Tenant = tenant.map(|tenant| {
            key.tenants
                .get_key_value(&Some(Arc::from(tenant)))
                .and_then(|(existing, _)| existing.clone())
                .unwrap_or_else(|| Arc::from(tenant))
        });
        let nonces = key.tenants.get(&tenant);
        if nonces.is_some_and(|nonces| nonces.contains(nonce)) {
            return NonceCheck::Replayed;
        }
        if nonces.is_some_and(|nonces| nonces.len() >= per_tenant) {
            return NonceCheck::Full;
        }
        if key.len >= per_key {
            return NonceCheck::KeyFull;
        }
        key.tenants
            .entry(tenant.clone())
            .or_default()
            .insert(Box::from(nonce));
        key.expiry
            .push(Reverse((expires_at_ms, tenant, Box::from(nonce))));
        key.len += 1;
        NonceCheck::Fresh
    }

    /// Unexpired nonces currently remembered, under every key.
    #[must_use]
    pub fn len(&self) -> usize {
        self.keys.values().map(|key| key.len).sum()
    }

    /// Whether no nonce is remembered.
    #[must_use]
    pub fn is_empty(&self) -> bool {
        self.len() == 0
    }
}

/// The timestamp acceptance window (WP-P1R findings 6 and 7).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) struct Freshness {
    /// Accepted distance from the runtime's clock, inclusive: at most the protocol's 30 s.
    pub(crate) skew_ms: u64,
    /// Earliest accepted timestamp: when this runtime started. An earlier request may have been
    /// accepted by a previous process (a restart) whose nonces are gone.
    pub(crate) not_before_ms: u64,
}

impl Freshness {
    /// The window for `skew` (capped at the protocol's) and a runtime started at `started_ms`.
    pub(crate) fn new(skew: Duration, started_ms: u64) -> Self {
        let skew_ms = u64::try_from(skew.as_millis()).unwrap_or(u64::MAX);
        Self {
            skew_ms: skew_ms.min(MAX_CLOCK_SKEW_MS),
            not_before_ms: started_ms,
        }
    }

    /// Why `timestamp_ms` is not acceptable at `now_ms`, if it is not.
    pub(crate) fn check(&self, timestamp_ms: u64, now_ms: u64) -> Result<(), &'static str> {
        if timestamp_ms.abs_diff(now_ms) > self.skew_ms {
            return Err("timestamp outside the allowed skew");
        }
        if timestamp_ms < self.not_before_ms {
            return Err("timestamp before the runtime started");
        }
        Ok(())
    }

    /// Until when a nonce stamped `timestamp_ms` must be remembered (inclusive).
    pub(crate) fn expiry(&self, timestamp_ms: u64) -> u64 {
        timestamp_ms.saturating_add(self.skew_ms)
    }
}

/// Longest app or tenant id the replay partitions accept (protocol `opaqueId`); longer ones go
/// to the unattributed partition, so a signed but invalid body cannot make partition keys large.
const MAX_ID_LEN: usize = 128;

/// The replay partition of a signed body: `"<appId> <tenantId>"` of its `context`, read by a
/// minimal probe (the full decode comes later). `None` if the body has no such ids.
pub(crate) fn tenant_of(body: &[u8]) -> Option<String> {
    #[derive(Deserialize)]
    struct Probe {
        context: Context,
    }
    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct Context {
        app_id: String,
        tenant_id: String,
    }
    let probe: Probe = serde_json::from_slice(body).ok()?;
    let Context { app_id, tenant_id } = probe.context;
    let valid = |id: &str| !id.is_empty() && id.len() <= MAX_ID_LEN && !id.contains(' ');
    (valid(&app_id) && valid(&tenant_id)).then(|| format!("{app_id} {tenant_id}"))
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
        // Still remembered at its expiry (inclusive), forgotten one millisecond later.
        assert_eq!(
            cache.check_and_insert("k", "n1", 200, 100),
            NonceCheck::Replayed
        );
        assert_eq!(
            cache.check_and_insert("k", "n1", 200, 101),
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
        assert_eq!(cache.check_and_insert("k", "c", 100, 51), NonceCheck::Fresh);
        assert_eq!(cache.len(), 2);
    }

    #[test]
    fn the_window_is_exact_and_starts_at_startup() {
        let window = Freshness::new(Duration::from_secs(30), 1_000_000);
        let now = 2_000_000;
        assert_eq!(window.check(now - 30_000, now), Ok(()));
        assert_eq!(window.check(now + 30_000, now), Ok(()));
        assert!(window.check(now - 30_001, now).is_err());
        assert!(window.check(now + 30_001, now).is_err());
        // A nonce stamped +30 s is remembered for as long as its timestamp is accepted.
        let stamped = now + 30_000;
        let expiry = window.expiry(stamped);
        assert_eq!(window.check(stamped, expiry), Ok(()));
        assert!(window.check(stamped, expiry + 1).is_err());
        // Before startup: refused even within the skew.
        let started = Freshness::new(Duration::from_secs(30), now);
        assert_eq!(
            started.check(now - 1, now),
            Err("timestamp before the runtime started")
        );
        // The skew can be tightened, never widened past the protocol's.
        assert_eq!(Freshness::new(Duration::from_secs(5), 0).skew_ms, 5_000);
        assert_eq!(
            Freshness::new(Duration::from_secs(60), 0).skew_ms,
            MAX_CLOCK_SKEW_MS
        );
    }

    #[test]
    fn partitions_come_from_the_signed_context() {
        let body = br#"{"protocol":1,"context":{"appId":"app_1","tenantId":"t-1","traceId":"x"},"input":{"a":[1,{"b":2}]}}"#;
        assert_eq!(tenant_of(body).as_deref(), Some("app_1 t-1"));
        for unattributed in [
            &br#"{"context":{"appId":"app_1"}}"#[..],
            br#"{"context":{"appId":"app_1","tenantId":""}}"#,
            br#"{"context":{"appId":"app 1","tenantId":"t"}}"#,
            br#"{"context":{"appId":1,"tenantId":"t"}}"#,
            b"not json",
        ] {
            assert_eq!(tenant_of(unattributed), None);
        }
        let long = format!(
            r#"{{"context":{{"appId":"a","tenantId":"{}"}}}}"#,
            "t".repeat(129)
        );
        assert_eq!(tenant_of(long.as_bytes()), None);
    }

    #[test]
    fn one_tenant_fills_only_its_own_partition() {
        let mut cache = ReplayCache::with_limits(2, 5);
        for nonce in ["a", "b"] {
            assert_eq!(
                cache.check_and_insert_for("k", Some("t1"), nonce, 100, 0),
                NonceCheck::Fresh
            );
        }
        assert_eq!(
            cache.check_and_insert_for("k", Some("t1"), "c", 100, 0),
            NonceCheck::Full
        );
        // Other tenants, the unattributed partition and other keys are unaffected.
        assert_eq!(
            cache.check_and_insert_for("k", Some("t2"), "c", 100, 0),
            NonceCheck::Fresh
        );
        assert_eq!(cache.check_and_insert("k", "d", 100, 0), NonceCheck::Fresh);
        assert_eq!(cache.check_and_insert("k2", "e", 100, 0), NonceCheck::Fresh);
        // A replay is found in the partition of the original.
        assert_eq!(
            cache.check_and_insert_for("k", Some("t1"), "a", 100, 0),
            NonceCheck::Replayed
        );
        // The key's own bound still holds across tenants.
        assert_eq!(
            cache.check_and_insert_for("k", Some("t3"), "f", 100, 0),
            NonceCheck::Fresh
        );
        assert_eq!(
            cache.check_and_insert_for("k", Some("t4"), "g", 100, 0),
            NonceCheck::KeyFull
        );
        assert_eq!(cache.len(), 6);
        // Expired entries free every partition, and empty partitions are dropped.
        assert_eq!(
            cache.check_and_insert_for("k", Some("t1"), "h", 200, 101),
            NonceCheck::Fresh
        );
        assert_eq!(cache.len(), 1);
    }
}
