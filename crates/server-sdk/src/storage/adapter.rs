//! The storage adapter: the small key-value interface feature storage runs on, the TS SDK's
//! `StorageAdapter` (`packages/server-sdk/src/storage/adapter.ts`) in Rust.
//!
//! - **Keys** are non-empty strings of at most [`MAX_KEY_BYTES`] UTF-8 bytes, ordered by their
//!   bytes (Postgres `COLLATE "C"`).
//! - **Values** are opaque bytes, at most [`MAX_VALUE_BYTES`].
//! - **Versions** start at 1 on create and grow by one on each update; a deleted key starts over.
//! - **`commit`** is atomic: every op's `expected_version` matches (`None`: the key must not
//!   exist) and all apply, or none does and the first mismatch is reported.

use crate::effects::BoxFuture;
use crate::error::HostError;

/// Longest key, in UTF-8 bytes.
pub const MAX_KEY_BYTES: usize = 1024;
/// Largest value, in bytes.
pub const MAX_VALUE_BYTES: usize = 128 * 1024;
/// Most ops in one commit.
pub const MAX_COMMIT_OPS: usize = 32;
/// Largest scan page.
pub const MAX_SCAN_LIMIT: usize = 1000;

/// A stored value and its version.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct StoredValue {
    pub value: Vec<u8>,
    pub version: u64,
}

/// One write of a commit: `value` `None` deletes the key.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CommitOp {
    pub key: String,
    pub value: Option<Vec<u8>>,
    /// The version the key must have now; `None`: the key must not exist.
    pub expected_version: Option<u64>,
}

/// What a commit did.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum CommitOutcome {
    /// Every op applied: the new version of each (0 for a delete).
    Committed { versions: Vec<u64> },
    /// Nothing applied: the op at this index did not find its expected version.
    Conflict { index: usize },
}

/// One stored entry of a scan.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ScanItem {
    pub key: String,
    pub value: Vec<u8>,
    pub version: u64,
}

/// One page of a scan: keys with the prefix in key order.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct ScanPage {
    pub items: Vec<ScanItem>,
    /// Present only when more keys with the prefix follow: pass it as `after` for the next page.
    pub next: Option<String>,
}

/// Where a scan starts and how much it returns.
#[derive(Debug, Clone, Copy)]
pub struct ScanOptions<'a> {
    /// Start after this key (exclusive).
    pub after: Option<&'a str>,
    /// 1 to [`MAX_SCAN_LIMIT`].
    pub limit: usize,
}

/// A key-value store with compare-and-set commits: what feature storage needs from a backend.
///
/// Implementations: [`MemoryStorage`](super::MemoryStorage) and, with the `postgres` feature,
/// `PostgresStorage`. An adapter error is a backend failure (connection, timeout); the SDK
/// fails the panel or submit closed.
pub trait StorageAdapter: Send + Sync {
    fn get<'a>(&'a self, key: &'a str) -> BoxFuture<'a, Result<Option<StoredValue>, HostError>>;

    fn commit<'a>(&'a self, ops: &'a [CommitOp])
    -> BoxFuture<'a, Result<CommitOutcome, HostError>>;

    fn scan<'a>(
        &'a self,
        prefix: &'a str,
        options: ScanOptions<'a>,
    ) -> BoxFuture<'a, Result<ScanPage, HostError>>;
}

/// Checks a key.
pub(crate) fn check_key(key: &str) -> Result<(), HostError> {
    if key.is_empty() || key.len() > MAX_KEY_BYTES {
        return Err(format!("keys are 1 to {MAX_KEY_BYTES} UTF-8 bytes").into());
    }
    Ok(())
}

/// Checks a commit's ops (count, distinct keys, sizes, versions).
pub(crate) fn check_commit(ops: &[CommitOp]) -> Result<(), HostError> {
    if ops.is_empty() || ops.len() > MAX_COMMIT_OPS {
        return Err(format!("a commit has 1 to {MAX_COMMIT_OPS} ops").into());
    }
    let mut keys = std::collections::BTreeSet::new();
    for op in ops {
        check_key(&op.key)?;
        if !keys.insert(op.key.as_str()) {
            return Err("commit ops must have distinct keys".into());
        }
        if op.value.as_ref().is_some_and(|v| v.len() > MAX_VALUE_BYTES) {
            return Err(format!("values are at most {MAX_VALUE_BYTES} bytes").into());
        }
        if op.expected_version == Some(0) {
            return Err("expected versions start at 1".into());
        }
    }
    Ok(())
}

/// Checks a scan's prefix and options.
pub(crate) fn check_scan(prefix: &str, options: &ScanOptions<'_>) -> Result<(), HostError> {
    if !prefix.is_empty() {
        check_key(prefix)?;
    }
    if let Some(after) = options.after {
        check_key(after)?;
    }
    if options.limit == 0 || options.limit > MAX_SCAN_LIMIT {
        return Err(format!("scan limits are 1 to {MAX_SCAN_LIMIT}").into());
    }
    Ok(())
}
