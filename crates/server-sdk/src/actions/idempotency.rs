//! Action idempotency entries in feature storage (spec §4.5; the TS SDK's `idempotency.ts`, the
//! same keys, values and counts): the result of one action call per (app, environment, tenant,
//! action, key), kept 24 h, so a replayed key returns the stored result without running the
//! action again.
//!
//! Entries live under `eachform/v1/<app>/<env>/<tenant>/_sys/actions/<action>/<key>`, each
//! tenant's live entries counted at `…/_sys/action-count/n` (changed in the same atomic commit
//! as the entry, deleted at zero) against a quota.
//!
//! - **States.** `pending` while `run` may be running (a lease: the deadline plus a minute),
//!   `completed` with the output, `unknown` when `run` may have committed but no result could be
//!   stored. A pending entry past its lease is unknown too. Neither ever falls back to "absent"
//!   while it is retained, so one key never runs the action twice.
//! - **Retention.** Completed and unknown entries 24 h, a pending one 24 h after its lease.
//!   After that an entry counts as absent: taken over when its key returns, and deleted by a
//!   bounded sweep that runs with new claims (once per tenant per minute and process, one page)
//!   and on demand ([`crate::EachformServer::sweep_action_results`]).

use std::collections::{HashMap, VecDeque};
use std::sync::{Mutex, PoisonError};

use eachform_protocol::canonical_json;
use serde_json::{Value, json};

use crate::storage::{
    CommitOp, CommitOutcome, MAX_COMMIT_OPS, ScanItem, ScanOptions, StorageAdapter, StorageService,
    StoredValue, backoff,
};

/// How long a completed or unknown entry is kept (and a pending one after its lease).
pub(crate) const IDEMPOTENCY_TTL_MS: u64 = 24 * 60 * 60 * 1000;
/// Default most live entries per tenant.
pub(crate) const DEFAULT_MAX_ENTRIES_PER_TENANT: u64 = 100_000;
/// Entries one sweep page looks at.
const SWEEP_PAGE: usize = 64;
/// Pages a claim at the quota sweeps at most before it refuses.
const QUOTA_SWEEP_PAGES: usize = 16;
/// A claim sweeps its tenant at most this often per process.
const SWEEP_INTERVAL_MS: u64 = 60_000;
/// Tenants whose sweep position and time a process remembers.
const MAX_TRACKED_TENANTS: usize = 10_000;
/// Attempts of a claim or a count change against concurrent writers.
const ATTEMPTS: u32 = 20;

const ACTIONS_NAMESPACE: &str = "actions";
const COUNT_NAMESPACE: &str = "action-count";

/// The state of an entry.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum EntryState {
    Pending,
    Completed,
    Unknown,
}

impl EntryState {
    const fn as_str(self) -> &'static str {
        match self {
            Self::Pending => "pending",
            Self::Completed => "completed",
            Self::Unknown => "unknown",
        }
    }
}

/// An entry as stored.
#[derive(Debug, Clone, PartialEq)]
pub(crate) struct Entry {
    pub(crate) state: EntryState,
    pub(crate) actor_id: String,
    pub(crate) input_digest: String,
    /// Unix ms: the end of a pending lease, else of retention.
    pub(crate) expires_at: f64,
    pub(crate) output: Option<Value>,
}

impl Entry {
    /// A new entry (times this SDK took from its clock are integers).
    pub(crate) fn new(
        state: EntryState,
        actor_id: &str,
        input_digest: &str,
        expires_at: u64,
        output: Option<Value>,
    ) -> Self {
        Self {
            state,
            actor_id: actor_id.to_owned(),
            input_digest: input_digest.to_owned(),
            #[allow(clippy::cast_precision_loss)] // unix ms fit a double exactly
            expires_at: expires_at as f64,
            output,
        }
    }

    fn retained_until(&self) -> f64 {
        #[allow(clippy::cast_precision_loss)]
        let ttl = IDEMPOTENCY_TTL_MS as f64;
        match self.state {
            EntryState::Pending => self.expires_at + ttl,
            _ => self.expires_at,
        }
    }

    /// The state at `now`: a pending entry past its lease is `unknown`.
    pub(crate) fn state_at(&self, now: u64) -> EntryState {
        #[allow(clippy::cast_precision_loss)]
        let now = now as f64;
        if self.state == EntryState::Pending && self.expires_at <= now {
            EntryState::Unknown
        } else {
            self.state
        }
    }

    fn encode(&self) -> Result<Vec<u8>, String> {
        let mut value = json!({
            "state": self.state.as_str(),
            "actorId": self.actor_id,
            "inputDigest": self.input_digest,
            "expiresAt": number(self.expires_at),
        });
        if let (Some(output), Value::Object(members)) = (&self.output, &mut value) {
            members.insert("output".to_owned(), output.clone());
        }
        canonical_json(&value).map_err(|e| e.to_string())
    }

    fn decode(bytes: &[u8]) -> Result<Self, String> {
        let value: Value = serde_json::from_slice(bytes)
            .map_err(|_| "stored idempotency entry is not JSON".to_owned())?;
        let malformed = || "stored idempotency entry is malformed".to_owned();
        let state = match value["state"].as_str() {
            Some("pending") => EntryState::Pending,
            Some("completed") => EntryState::Completed,
            Some("unknown") => EntryState::Unknown,
            _ => return Err(malformed()),
        };
        Ok(Self {
            state,
            actor_id: value["actorId"].as_str().ok_or_else(malformed)?.to_owned(),
            input_digest: value["inputDigest"]
                .as_str()
                .ok_or_else(malformed)?
                .to_owned(),
            expires_at: value["expiresAt"].as_f64().ok_or_else(malformed)?,
            output: value.get("output").cloned(),
        })
    }
}

/// An integral double as an integer (as `JSON.stringify` writes it), else as it is.
fn number(value: f64) -> Value {
    #[allow(clippy::cast_possible_truncation, clippy::cast_precision_loss)]
    let integral = value.fract() == 0.0 && value.abs() < 9_007_199_254_740_992.0;
    if integral {
        #[allow(clippy::cast_possible_truncation)]
        return json!(value as i64);
    }
    json!(value)
}

/// What a claim found.
#[derive(Debug)]
pub(crate) enum Claim {
    /// The key is ours, at this version.
    Claimed(u64),
    /// A retained entry holds the key.
    Existing(Entry),
}

/// Why a claim failed.
#[derive(Debug)]
pub(crate) enum ClaimError {
    /// The tenant holds its quota of live entries.
    Quota(String),
    /// Storage failed, or the key stayed contended.
    Store(String),
}

/// One sweep page.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct SweepPage {
    deleted: u64,
    scanned: u64,
    /// The page reached the end of the tenant's entries.
    wrapped: bool,
}

/// What [`crate::EachformServer::sweep_action_results`] did.
#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Serialize)]
pub struct SweepReport {
    /// Entries deleted.
    pub deleted: u64,
    /// Entries looked at.
    pub scanned: u64,
    /// Every entry of the tenant was looked at.
    pub complete: bool,
}

/// Per tenant: where the next sweep page starts, and when the last claim-time sweep ran.
#[derive(Debug, Default)]
struct Sweeps {
    tenants: HashMap<String, (Option<String>, Option<u64>)>,
    order: VecDeque<String>,
}

impl Sweeps {
    fn track(&mut self, tenant: &str) -> &mut (Option<String>, Option<u64>) {
        if !self.tenants.contains_key(tenant) {
            if self.tenants.len() >= MAX_TRACKED_TENANTS
                && let Some(oldest) = self.order.pop_front()
            {
                self.tenants.remove(&oldest);
            }
            self.order.push_back(tenant.to_owned());
        }
        self.tenants.entry(tenant.to_owned()).or_default()
    }
}

/// What a server keeps between calls: the quota and each tenant's sweep position.
#[derive(Debug)]
pub(crate) struct IdempotencyState {
    quota: u64,
    sweeps: Mutex<Sweeps>,
}

impl IdempotencyState {
    pub(crate) fn new(quota: u64) -> Self {
        Self {
            quota,
            sweeps: Mutex::new(Sweeps::default()),
        }
    }

    /// The port over `storage`.
    pub(crate) const fn port<'a>(&'a self, storage: &'a StorageService) -> IdempotencyPort<'a> {
        IdempotencyPort {
            storage,
            state: self,
        }
    }
}

/// Idempotency entries on the server's storage adapter, scoped to its app and environment.
#[derive(Debug, Clone, Copy)]
pub(crate) struct IdempotencyPort<'a> {
    storage: &'a StorageService,
    state: &'a IdempotencyState,
}

fn parse_count(entry: Option<&StoredValue>) -> Result<u64, String> {
    let Some(entry) = entry else {
        return Ok(0);
    };
    let value: Value = serde_json::from_slice(&entry.value)
        .map_err(|_| "stored action count is not JSON".to_owned())?;
    value["count"]
        .as_u64()
        .filter(|count| *count <= 9_007_199_254_740_991)
        .ok_or_else(|| "stored action count is malformed".to_owned())
}

/// The op that sets the tenant's count (deleting it at zero, so idle tenants leave nothing).
fn count_op(key: &str, current: Option<&StoredValue>, count: u64) -> CommitOp {
    CommitOp {
        key: key.to_owned(),
        value: (count > 0).then(|| format!("{{\"count\":{count}}}").into_bytes()),
        expected_version: current.map(|c| c.version),
    }
}

fn claimed_version(outcome: &CommitOutcome) -> Option<u64> {
    match outcome {
        CommitOutcome::Committed { versions } => versions.first().copied(),
        CommitOutcome::Conflict { .. } => None,
    }
}

impl IdempotencyPort<'_> {
    fn adapter(&self) -> &dyn StorageAdapter {
        self.storage.adapter().as_ref()
    }

    fn entry_key(&self, tenant: &str, action: &str, key: &str) -> Result<String, String> {
        self.storage
            .system_key(tenant, ACTIONS_NAMESPACE, &[action, key])
            .map_err(|e| e.to_string())
    }

    fn count_key(&self, tenant: &str) -> Result<String, String> {
        self.storage
            .system_key(tenant, COUNT_NAMESPACE, &["n"])
            .map_err(|e| e.to_string())
    }

    fn with_sweeps<T>(&self, work: impl FnOnce(&mut Sweeps) -> T) -> T {
        let mut sweeps = self
            .state
            .sweeps
            .lock()
            .unwrap_or_else(PoisonError::into_inner);
        work(&mut sweeps)
    }

    /// Deletes `items` (each still at its scanned version) and lowers the count by as many.
    async fn remove(&self, tenant: &str, items: Vec<ScanItem>) -> Result<u64, String> {
        let count_key = self.count_key(tenant)?;
        let mut pending = items;
        let mut deleted = 0;
        let mut attempt = 0;
        while attempt < ATTEMPTS && !pending.is_empty() {
            backoff(attempt).await;
            attempt += 1;
            let batch: Vec<ScanItem> = pending.iter().take(MAX_COMMIT_OPS - 1).cloned().collect();
            let counter = self
                .adapter()
                .get(&count_key)
                .await
                .map_err(|e| e.to_string())?;
            let count = parse_count(counter.as_ref())?;
            let mut ops: Vec<CommitOp> = batch
                .iter()
                .map(|item| CommitOp {
                    key: item.key.clone(),
                    value: None,
                    expected_version: Some(item.version),
                })
                .collect();
            let size = u64::try_from(batch.len()).unwrap_or(u64::MAX);
            ops.push(count_op(
                &count_key,
                counter.as_ref(),
                count.saturating_sub(size),
            ));
            match self
                .adapter()
                .commit(&ops)
                .await
                .map_err(|e| e.to_string())?
            {
                CommitOutcome::Committed { .. } => {
                    deleted += size;
                    pending.drain(..batch.len());
                }
                CommitOutcome::Conflict { index } if index < batch.len() => {
                    // That entry changed (taken over, completed): not ours to delete any more.
                    pending.remove(index);
                }
                // The counter moved under us: read it again.
                CommitOutcome::Conflict { .. } => {}
            }
        }
        Ok(deleted)
    }

    /// Deletes up to one page of the tenant's entries past their retention, continuing where
    /// the last page of this process stopped (from the first entry with `restart`).
    async fn sweep(&self, tenant: &str, now: u64, restart: bool) -> Result<SweepPage, String> {
        let after = self.with_sweeps(|sweeps| {
            let state = sweeps.track(tenant);
            if restart {
                state.0 = None;
            }
            state.0.clone()
        });
        let prefix = self
            .storage
            .system_prefix(tenant, ACTIONS_NAMESPACE)
            .map_err(|e| e.to_string())?;
        let page = self
            .adapter()
            .scan(
                &prefix,
                ScanOptions {
                    after: after.as_deref(),
                    limit: SWEEP_PAGE,
                },
            )
            .await
            .map_err(|e| e.to_string())?;
        #[allow(clippy::cast_precision_loss)]
        let now_f = now as f64;
        let scanned = u64::try_from(page.items.len()).unwrap_or(u64::MAX);
        let wrapped = page.next.is_none();
        let next = if wrapped {
            None
        } else {
            page.items.last().map(|item| item.key.clone())
        };
        self.with_sweeps(|sweeps| sweeps.track(tenant).0 = next);
        // An entry this SDK cannot read is not ours to judge: an operator removes it.
        let expired: Vec<ScanItem> = page
            .items
            .into_iter()
            .filter(|item| Entry::decode(&item.value).is_ok_and(|e| e.retained_until() <= now_f))
            .collect();
        let deleted = if expired.is_empty() {
            0
        } else {
            self.remove(tenant, expired).await?
        };
        Ok(SweepPage {
            deleted,
            scanned,
            wrapped,
        })
    }

    /// Returns the retained entry for the key, or claims it with `pending` (compare-and-set: of
    /// two concurrent callers exactly one claims it). An entry past its retention is taken over.
    pub(crate) async fn claim(
        &self,
        tenant: &str,
        action: &str,
        key: &str,
        pending: &Entry,
        now: u64,
    ) -> Result<Claim, ClaimError> {
        let store = ClaimError::Store;
        let entry_key = self.entry_key(tenant, action, key).map_err(store)?;
        let count_key = self.count_key(tenant).map_err(store)?;
        let bytes = pending.encode().map_err(store)?;
        let due = self.with_sweeps(|sweeps| {
            let state = sweeps.track(tenant);
            let due = state
                .1
                .is_none_or(|at| now.saturating_sub(at) >= SWEEP_INTERVAL_MS);
            if due {
                state.1 = Some(now);
            }
            due
        });
        let mut swept = false;
        if due {
            self.sweep(tenant, now, false).await.map_err(store)?;
            swept = true;
        }
        #[allow(clippy::cast_precision_loss)]
        let now_f = now as f64;
        let mut attempt = 0;
        while attempt < ATTEMPTS {
            backoff(attempt).await;
            attempt += 1;
            let stored = self
                .adapter()
                .get(&entry_key)
                .await
                .map_err(|e| store(e.to_string()))?;
            if let Some(stored) = stored {
                let entry = Entry::decode(&stored.value).map_err(store)?;
                if entry.retained_until() > now_f {
                    return Ok(Claim::Existing(entry));
                }
                // Past retention: take it over (the tenant's count is unchanged).
                let op = CommitOp {
                    key: entry_key.clone(),
                    value: Some(bytes.clone()),
                    expected_version: Some(stored.version),
                };
                let outcome = self
                    .adapter()
                    .commit(&[op])
                    .await
                    .map_err(|e| store(e.to_string()))?;
                if let Some(version) = claimed_version(&outcome) {
                    return Ok(Claim::Claimed(version));
                }
                continue;
            }
            let counter = self
                .adapter()
                .get(&count_key)
                .await
                .map_err(|e| store(e.to_string()))?;
            let count = parse_count(counter.as_ref()).map_err(store)?;
            if count >= self.state.quota {
                // Make room once from expired entries (a bounded number of pages), then refuse.
                if !swept {
                    swept = true;
                    let mut deleted = 0;
                    for _ in 0..QUOTA_SWEEP_PAGES {
                        let page = self.sweep(tenant, now, false).await.map_err(store)?;
                        deleted += page.deleted;
                        if deleted > 0 || page.wrapped {
                            break;
                        }
                    }
                    if deleted > 0 {
                        continue;
                    }
                }
                return Err(ClaimError::Quota(format!(
                    "tenant holds {} action results (max_action_results_per_tenant)",
                    self.state.quota
                )));
            }
            let ops = [
                CommitOp {
                    key: entry_key.clone(),
                    value: Some(bytes.clone()),
                    expected_version: None,
                },
                count_op(&count_key, counter.as_ref(), count + 1),
            ];
            let outcome = self
                .adapter()
                .commit(&ops)
                .await
                .map_err(|e| store(e.to_string()))?;
            if let Some(version) = claimed_version(&outcome) {
                return Ok(Claim::Claimed(version));
            }
        }
        Err(store("idempotency key is contended".to_owned()))
    }

    /// Replaces the claimed entry with its final state; `false` if it changed meanwhile.
    pub(crate) async fn complete(
        &self,
        tenant: &str,
        action: &str,
        key: &str,
        version: u64,
        entry: &Entry,
    ) -> Result<bool, String> {
        let op = CommitOp {
            key: self.entry_key(tenant, action, key)?,
            value: Some(entry.encode()?),
            expected_version: Some(version),
        };
        let outcome = self
            .adapter()
            .commit(&[op])
            .await
            .map_err(|e| e.to_string())?;
        Ok(matches!(outcome, CommitOutcome::Committed { .. }))
    }

    /// Deletes the claimed entry so the key can be used again (a definite failure).
    pub(crate) async fn release(
        &self,
        tenant: &str,
        action: &str,
        key: &str,
        version: u64,
    ) -> Result<(), String> {
        let entry_key = self.entry_key(tenant, action, key)?;
        let stored = self
            .adapter()
            .get(&entry_key)
            .await
            .map_err(|e| e.to_string())?;
        let Some(stored) = stored.filter(|s| s.version == version) else {
            return Ok(());
        };
        let item = ScanItem {
            key: entry_key,
            value: stored.value,
            version: stored.version,
        };
        self.remove(tenant, vec![item]).await.map(|_| ())
    }

    /// Sweeps a tenant from its first entry, at most `max_pages` pages.
    pub(crate) async fn sweep_tenant(
        &self,
        tenant: &str,
        now: u64,
        max_pages: u32,
    ) -> Result<SweepReport, String> {
        let mut report = SweepReport {
            deleted: 0,
            scanned: 0,
            complete: false,
        };
        for page in 0..max_pages {
            let result = self.sweep(tenant, now, page == 0).await?;
            report.deleted += result.deleted;
            report.scanned += result.scanned;
            if result.wrapped {
                report.complete = true;
                break;
            }
        }
        Ok(report)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn entries_round_trip_and_age() {
        let entry = Entry::new(EntryState::Pending, "u", "sha256:x", 1000, None);
        let decoded = Entry::decode(&entry.encode().unwrap_or_default()).ok();
        assert_eq!(decoded.as_ref(), Some(&entry));
        assert_eq!(entry.state_at(999), EntryState::Pending);
        assert_eq!(entry.state_at(1000), EntryState::Unknown);
        assert!(Entry::decode(b"{}").is_err());
        assert_eq!(
            String::from_utf8(entry.encode().unwrap_or_default()).ok(),
            Some(
                r#"{"actorId":"u","expiresAt":1000,"inputDigest":"sha256:x","state":"pending"}"#
                    .to_owned()
            )
        );
    }

    #[test]
    fn counts() {
        let stored = StoredValue {
            value: br#"{"count":3}"#.to_vec(),
            version: 3,
        };
        assert_eq!(parse_count(Some(&stored)), Ok(3));
        assert_eq!(parse_count(None), Ok(0));
        assert!(count_op("k", Some(&stored), 0).value.is_none());
        assert_eq!(
            count_op("k", None, 2).value,
            Some(br#"{"count":2}"#.to_vec())
        );
    }
}
