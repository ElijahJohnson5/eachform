//! One generation as served, and the lease that bounds it in managed mode.

use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};

use eachform_protocol::utc::UnixSeconds;
use hyper::body::Bytes;

use crate::installations::Installations;

/// One generation as served: the verified installations and, in managed mode, the snapshot's
/// lease and installation index. Requests take one `Arc<Active>` and keep it (spec §5.2: one
/// generation per request); activation replaces the whole value at once.
#[derive(Debug)]
pub struct Active {
    pub(super) installations: Arc<Installations>,
    pub(super) lease: Option<Lease>,
    /// Set the first time the lease is seen ended. Expiry is one-way: a wall clock that later
    /// steps back before `notAfter` must not make this generation eligible again.
    expired: AtomicBool,
}

impl Active {
    /// A generation without a lease (local mode).
    #[must_use]
    pub fn local(installations: Installations) -> Self {
        Self {
            installations: Arc::new(installations),
            lease: None,
            expired: AtomicBool::new(false),
        }
    }

    /// A managed generation with its lease.
    #[must_use]
    pub fn managed(installations: Installations, lease: Lease) -> Self {
        Self {
            installations: Arc::new(installations),
            lease: Some(lease),
            expired: AtomicBool::new(false),
        }
    }

    /// The verified installations.
    #[must_use]
    pub fn installations(&self) -> &Arc<Installations> {
        &self.installations
    }

    /// The lease (managed mode).
    #[must_use]
    pub fn lease(&self) -> Option<&Lease> {
        self.lease.as_ref()
    }

    /// Whether the lease has ended at `now`, or was already seen ended at an earlier check.
    /// Never true without a lease (local mode).
    pub(super) fn lease_ended(&self, now: UnixSeconds) -> bool {
        let Some(lease) = &self.lease else {
            return false;
        };
        if self.expired.load(Ordering::Acquire) {
            return true;
        }
        if now >= lease.not_after {
            self.expired.store(true, Ordering::Release);
            return true;
        }
        false
    }
}

/// What bounds a managed generation (ADR-0008).
#[derive(Debug, Clone)]
pub struct Lease {
    /// `notAfter` of the snapshot, Unix seconds.
    pub not_after: UnixSeconds,
    /// The same as `utcSeconds` text.
    pub not_after_text: String,
    /// Object digest of the snapshot.
    pub snapshot_digest: String,
    /// The signed installation index envelope, canonical JSON bytes (`GET /v1/installation-index`).
    pub index_envelope: Bytes,
}
