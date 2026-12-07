//! The journal of one action-sequence execution (ADR-0018; the TS SDK's `sequence-journal.ts`,
//! the same key and canonical JSON): which steps succeeded, failed or are unknown, under which
//! idempotency key each action step ran and which record version each transition wrote, and a
//! lease while an attempt runs. Kept 30 days in feature storage at
//! `<tenant>/_sys/sequences/<feature>/<execution>`.

use eachform_protocol::canonical_json;
use serde_json::{Map, Value, json};

use crate::storage::{CommitOp, CommitOutcome, StorageService};

/// How long a journal is kept after the execution started.
pub(crate) const JOURNAL_TTL_MS: u64 = 30 * 24 * 60 * 60 * 1000;
/// How long an attempt holds the execution.
pub(crate) const JOURNAL_LEASE_MS: u64 = 5 * 60 * 1000;

const NAMESPACE: &str = "sequences";

/// One step as journaled.
#[derive(Debug, Clone, PartialEq)]
pub(crate) struct JournalStep {
    pub(crate) id: String,
    /// `transition` or `action`.
    pub(crate) kind: &'static str,
    /// `succeeded`, `failed`, `unknown` or `pending`.
    pub(crate) state: &'static str,
    /// Why it failed or is unknown (a problem code).
    pub(crate) code: Option<String>,
    /// Transition: the record version it wrote.
    pub(crate) version: Option<Value>,
    /// Action: the idempotency key it ran (or runs) under.
    pub(crate) key: Option<String>,
}

impl JournalStep {
    fn to_json(&self) -> Value {
        let mut step = Map::new();
        step.insert("id".to_owned(), json!(self.id));
        step.insert("kind".to_owned(), json!(self.kind));
        step.insert("state".to_owned(), json!(self.state));
        if let Some(code) = &self.code {
            step.insert("code".to_owned(), json!(code));
        }
        if let Some(version) = &self.version {
            step.insert("version".to_owned(), version.clone());
        }
        if let Some(key) = &self.key {
            step.insert("key".to_owned(), json!(key));
        }
        Value::Object(step)
    }

    fn decode(value: &Value) -> Option<Self> {
        let kind = match value["kind"].as_str()? {
            "transition" => "transition",
            "action" => "action",
            _ => return None,
        };
        let state = match value["state"].as_str()? {
            "succeeded" => "succeeded",
            "failed" => "failed",
            "unknown" => "unknown",
            "pending" => "pending",
            _ => return None,
        };
        Some(Self {
            id: value["id"].as_str()?.to_owned(),
            kind,
            state,
            code: value["code"].as_str().map(str::to_owned),
            version: value.get("version").filter(|v| v.is_number()).cloned(),
            key: value["key"].as_str().map(str::to_owned),
        })
    }

    /// The step as the browser sees it.
    pub(crate) fn outcome(&self) -> Value {
        let mut step = json!({ "id": self.id, "kind": self.kind, "state": self.state });
        if let (Some(code), Value::Object(members)) = (&self.code, &mut step) {
            members.insert("code".to_owned(), json!(code));
        }
        step
    }
}

/// One execution's journal.
#[derive(Debug, Clone, PartialEq)]
pub(crate) struct Journal {
    pub(crate) actor_id: String,
    pub(crate) page: String,
    pub(crate) form: String,
    /// Digest of the execution's normalized input.
    pub(crate) input_digest: String,
    /// Unix ms until which an attempt holds the execution; `0` when none runs.
    pub(crate) lease_until: f64,
    pub(crate) created_at: f64,
    pub(crate) expires_at: f64,
    pub(crate) steps: Vec<JournalStep>,
}

/// A stored time as JSON (an integral one as an integer).
fn time(value: f64) -> Value {
    eachform_protocol::values::EvalValue::Number(value).to_json()
}

impl Journal {
    fn encode(&self) -> Result<Vec<u8>, String> {
        let value = json!({
            "actorId": self.actor_id,
            "page": self.page,
            "form": self.form,
            "inputDigest": self.input_digest,
            "leaseUntil": time(self.lease_until),
            "createdAt": time(self.created_at),
            "expiresAt": time(self.expires_at),
            "steps": self.steps.iter().map(JournalStep::to_json).collect::<Vec<_>>(),
        });
        canonical_json(&value).map_err(|e| e.to_string())
    }

    fn decode(bytes: &[u8]) -> Result<Self, String> {
        let value: Value = serde_json::from_slice(bytes)
            .map_err(|_| "stored sequence journal is not JSON".to_owned())?;
        let malformed = || "stored sequence journal is malformed".to_owned();
        let steps = value["steps"]
            .as_array()
            .ok_or_else(malformed)?
            .iter()
            .map(JournalStep::decode)
            .collect::<Option<Vec<_>>>()
            .ok_or_else(malformed)?;
        let text = |key: &str| value[key].as_str().map(str::to_owned).ok_or_else(malformed);
        let number = |key: &str| value[key].as_f64().ok_or_else(malformed);
        Ok(Self {
            actor_id: text("actorId")?,
            page: text("page")?,
            form: text("form")?,
            input_digest: text("inputDigest")?,
            lease_until: number("leaseUntil")?,
            created_at: number("createdAt")?,
            expires_at: number("expiresAt")?,
            steps,
        })
    }
}

/// Where one execution's journal lives.
#[derive(Debug, Clone, Copy)]
pub(crate) struct JournalScope<'a> {
    pub(crate) tenant_id: &'a str,
    pub(crate) feature: &'a str,
    pub(crate) execution: &'a str,
}

fn key_of(storage: &StorageService, scope: JournalScope<'_>) -> Result<String, String> {
    storage
        .system_key(
            scope.tenant_id,
            NAMESPACE,
            &[scope.feature, scope.execution],
        )
        .map_err(|e| e.to_string())
}

/// The entry and its version, or `None`.
pub(crate) async fn read(
    storage: &StorageService,
    scope: JournalScope<'_>,
) -> Result<Option<(Journal, u64)>, String> {
    let key = key_of(storage, scope)?;
    let stored = storage
        .adapter()
        .get(&key)
        .await
        .map_err(|e| e.to_string())?;
    stored
        .map(|stored| Journal::decode(&stored.value).map(|journal| (journal, stored.version)))
        .transpose()
}

/// Writes `journal` if the entry is still at `expected` (`None`: absent): the new version, or
/// `None` when it changed meanwhile.
pub(crate) async fn write(
    storage: &StorageService,
    scope: JournalScope<'_>,
    journal: &Journal,
    expected: Option<u64>,
) -> Result<Option<u64>, String> {
    let op = CommitOp {
        key: key_of(storage, scope)?,
        value: Some(journal.encode()?),
        expected_version: expected,
    };
    match storage
        .adapter()
        .commit(&[op])
        .await
        .map_err(|e| e.to_string())?
    {
        CommitOutcome::Committed { versions } => Ok(versions.first().copied()),
        CommitOutcome::Conflict { .. } => Ok(None),
    }
}

/// Deletes the entry if still at `version` (an execution that changed nothing).
pub(crate) async fn remove(
    storage: &StorageService,
    scope: JournalScope<'_>,
    version: u64,
) -> Result<(), String> {
    let op = CommitOp {
        key: key_of(storage, scope)?,
        value: None,
        expected_version: Some(version),
    };
    storage
        .adapter()
        .commit(&[op])
        .await
        .map(|_| ())
        .map_err(|e| e.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn journals_round_trip_canonically() {
        let journal = Journal {
            actor_id: "u".to_owned(),
            page: "p".to_owned(),
            form: "f".to_owned(),
            input_digest: "sha256:x".to_owned(),
            lease_until: 0.0,
            created_at: 1000.0,
            expires_at: 2000.0,
            steps: vec![JournalStep {
                id: "s".to_owned(),
                kind: "action",
                state: "succeeded",
                code: None,
                version: None,
                key: Some("k".to_owned()),
            }],
        };
        let bytes = journal.encode().unwrap_or_default();
        assert_eq!(
            String::from_utf8_lossy(&bytes),
            r#"{"actorId":"u","createdAt":1000,"expiresAt":2000,"form":"f","inputDigest":"sha256:x","leaseUntil":0,"page":"p","steps":[{"id":"s","key":"k","kind":"action","state":"succeeded"}]}"#
        );
        assert_eq!(Journal::decode(&bytes).ok(), Some(journal));
    }
}
