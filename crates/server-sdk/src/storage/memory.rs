//! An in-memory [`StorageAdapter`]: for tests, development and single-process hosts that keep no
//! feature data across restarts. The TS SDK's `memoryStore`.

use std::collections::BTreeMap;
use std::ops::Bound;
use std::sync::{Mutex, PoisonError};

use super::adapter::{
    CommitOp, CommitOutcome, ScanItem, ScanOptions, ScanPage, StorageAdapter, StoredValue,
    check_commit, check_key, check_scan,
};
use crate::effects::BoxFuture;
use crate::error::HostError;

/// Entries in key order behind one lock; every commit is atomic.
#[derive(Debug, Default)]
pub struct MemoryStorage {
    entries: Mutex<BTreeMap<String, StoredValue>>,
}

impl MemoryStorage {
    #[must_use]
    pub fn new() -> Self {
        Self::default()
    }

    /// Every entry, in key order (a copy).
    #[must_use]
    pub fn entries(&self) -> Vec<(String, StoredValue)> {
        let entries = self.entries.lock().unwrap_or_else(PoisonError::into_inner);
        entries
            .iter()
            .map(|(key, value)| (key.clone(), value.clone()))
            .collect()
    }

    fn commit_now(&self, ops: &[CommitOp]) -> Result<CommitOutcome, HostError> {
        check_commit(ops)?;
        let mut entries = self.entries.lock().unwrap_or_else(PoisonError::into_inner);
        for (index, op) in ops.iter().enumerate() {
            if entries.get(&op.key).map(|entry| entry.version) != op.expected_version {
                return Ok(CommitOutcome::Conflict { index });
            }
        }
        let versions = ops
            .iter()
            .map(|op| match &op.value {
                None => {
                    entries.remove(&op.key);
                    0
                }
                Some(value) => {
                    let version = entries.get(&op.key).map_or(0, |entry| entry.version) + 1;
                    entries.insert(
                        op.key.clone(),
                        StoredValue {
                            value: value.clone(),
                            version,
                        },
                    );
                    version
                }
            })
            .collect();
        Ok(CommitOutcome::Committed { versions })
    }

    fn scan_now(&self, prefix: &str, options: ScanOptions<'_>) -> Result<ScanPage, HostError> {
        check_scan(prefix, &options)?;
        let entries = self.entries.lock().unwrap_or_else(PoisonError::into_inner);
        let start = match options.after {
            Some(after) if after >= prefix => Bound::Excluded(after.to_owned()),
            _ => Bound::Included(prefix.to_owned()),
        };
        let mut page = ScanPage::default();
        for (key, entry) in entries.range((start, Bound::Unbounded)) {
            if !key.starts_with(prefix) {
                break;
            }
            if page.items.len() == options.limit {
                page.next = page.items.last().map(|item| item.key.clone());
                break;
            }
            page.items.push(ScanItem {
                key: key.clone(),
                value: entry.value.clone(),
                version: entry.version,
            });
        }
        Ok(page)
    }
}

impl StorageAdapter for MemoryStorage {
    fn get<'a>(&'a self, key: &'a str) -> BoxFuture<'a, Result<Option<StoredValue>, HostError>> {
        Box::pin(async move {
            check_key(key)?;
            let entries = self.entries.lock().unwrap_or_else(PoisonError::into_inner);
            Ok(entries.get(key).cloned())
        })
    }

    fn commit<'a>(
        &'a self,
        ops: &'a [CommitOp],
    ) -> BoxFuture<'a, Result<CommitOutcome, HostError>> {
        Box::pin(async move { self.commit_now(ops) })
    }

    fn scan<'a>(
        &'a self,
        prefix: &'a str,
        options: ScanOptions<'a>,
    ) -> BoxFuture<'a, Result<ScanPage, HostError>> {
        Box::pin(async move { self.scan_now(prefix, options) })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn put(key: &str, value: &str, expected: Option<u64>) -> CommitOp {
        CommitOp {
            key: key.to_owned(),
            value: Some(value.as_bytes().to_vec()),
            expected_version: expected,
        }
    }

    #[tokio::test]
    async fn commits_are_compare_and_set_and_atomic() {
        let store = MemoryStorage::new();
        let first = store.commit(&[put("a", "1", None)]).await.ok();
        assert_eq!(first, Some(CommitOutcome::Committed { versions: vec![1] }));
        let conflict = store
            .commit(&[put("b", "1", None), put("a", "2", None)])
            .await
            .ok();
        assert_eq!(conflict, Some(CommitOutcome::Conflict { index: 1 }));
        assert!(store.get("b").await.ok().flatten().is_none());
        let second = store.commit(&[put("a", "2", Some(1))]).await.ok();
        assert_eq!(second, Some(CommitOutcome::Committed { versions: vec![2] }));
        let removed = store
            .commit(&[CommitOp {
                key: "a".to_owned(),
                value: None,
                expected_version: Some(2),
            }])
            .await
            .ok();
        assert_eq!(
            removed,
            Some(CommitOutcome::Committed { versions: vec![0] })
        );
        assert!(store.commit(&[]).await.is_err());
    }

    #[tokio::test]
    async fn scans_a_prefix_in_pages() {
        let store = MemoryStorage::new();
        for key in ["p/a", "p/b", "p/c", "q/a"] {
            let _ = store.commit(&[put(key, "x", None)]).await;
        }
        let page = store
            .scan(
                "p/",
                ScanOptions {
                    after: None,
                    limit: 2,
                },
            )
            .await
            .unwrap_or_default();
        let keys: Vec<_> = page.items.iter().map(|i| i.key.as_str()).collect();
        assert_eq!(keys, ["p/a", "p/b"]);
        assert_eq!(page.next.as_deref(), Some("p/b"));
        let rest = store
            .scan(
                "p/",
                ScanOptions {
                    after: Some("p/b"),
                    limit: 2,
                },
            )
            .await
            .unwrap_or_default();
        assert_eq!(rest.items.len(), 1);
        assert_eq!(rest.next, None);
    }
}
