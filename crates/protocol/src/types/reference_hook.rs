//! Reference hook input: `job.beforeComplete` 1.0.0.

use serde::{Deserialize, Serialize};

use super::WireDocument;
use crate::documents::Document;

/// Input snapshot for the reference app's `job.beforeComplete` 1.0.0 hook.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct JobBeforeCompleteInput {
    /// Job being completed.
    pub job: CompletionJob,
    /// Host-verified evidence.
    pub evidence: CompletionEvidence,
}

impl WireDocument for JobBeforeCompleteInput {
    const DOCUMENT: Document = Document::JobBeforeCompleteInputV1;
}

/// Job being completed.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CompletionJob {
    /// Job ID.
    pub id: String,
    /// Job kind.
    pub kind: JobKind,
    /// Value in integer cents.
    pub value_cents: u64,
    /// Host status, e.g. `in_progress`.
    pub status: String,
}

/// Job kind.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum JobKind {
    /// Commercial job.
    Commercial,
    /// Standard job.
    Standard,
}

/// Host-verified completion evidence.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CompletionEvidence {
    /// Verified photo references.
    pub verified_photo_refs: Vec<PhotoRef>,
    /// Whether the checklist is complete.
    pub checklist_complete: bool,
    /// Supervisor approval record; serialized as `null` when absent.
    pub supervisor_approval: Option<SupervisorApproval>,
}

/// Verified photo reference.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PhotoRef {
    /// Photo record ID.
    pub id: String,
}

/// Host-verified supervisor approval record.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SupervisorApproval {
    /// Whether the supervisor approved.
    pub approved: bool,
    /// Approving user ID.
    pub approver_id: String,
}
