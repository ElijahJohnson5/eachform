use laravel::model::model;
use laravel::prelude::*;
use laravel::str::Uuid;
use laravel::time::Timestamp;
use serde::{Deserialize, Serialize};

/// One revision of a provider-owned behavioural suite for one hook of a feature (ADR-0026): the
/// acceptance fixtures (a blob under `digest`) every guard-bearing release of the feature must
/// pass before it can be approved. Append-only; the highest revision is the current one.
#[model]
pub struct GuardSuite {
    pub id: Uuid,
    pub application_id: Uuid,
    /// The feature slug (a suite may be pushed before the feature's first draft).
    pub feature: String,
    pub hook: String,
    pub revision: i64,
    pub digest: String,
    pub case_count: i32,
    /// The case names in order: a build's evidence must report exactly these.
    pub case_names: serde_json::Value,
    pub pushed_by: Option<i64>,
    pub created_at: Timestamp,
    pub updated_at: Timestamp,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, Enum)]
#[serde(rename_all = "snake_case")]
pub enum EvidenceOutcome {
    Passed,
    Failed,
}

/// What running one suite revision on one artifact gave (ADR-0026), recorded from the build that
/// produced the artifact. `document_digest` names the canonical evidence document (a blob).
#[model(table = "guard_evidence")]
pub struct GuardEvidence {
    pub id: Uuid,
    pub artifact_id: Uuid,
    pub build_run_id: Uuid,
    pub suite_id: Uuid,
    pub hook: String,
    pub suite_revision: i64,
    pub suite_digest: String,
    pub contract_digest: String,
    pub manifest_digest: String,
    pub outcome: EvidenceOutcome,
    pub passed: i32,
    pub total: i32,
    /// Names of the failed (or missing) cases.
    pub failures: serde_json::Value,
    pub document_digest: String,
    pub created_at: Timestamp,
    pub updated_at: Timestamp,
}

/// The host's coordinated guard rollout state for one tenant and hook (ADR-0021).
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, Enum)]
#[serde(rename_all = "snake_case")]
pub enum RolloutState {
    /// A candidate guard set is staged; completions wait for activation.
    Staging,
    /// The guard set is enforced at `generation`.
    Open,
    /// Activation was refused (a runtime did not prove readiness).
    Blocked,
    /// The operator's emergency stop.
    Suspended,
}

/// One report of a host's guard rollout (append-only): the latest one per tenant and hook is the
/// rollout's state as the host last told it.
#[model]
pub struct GuardRollout {
    pub id: i64,
    pub environment_id: Uuid,
    pub tenant_id: Uuid,
    pub hook: String,
    pub state: RolloutState,
    pub generation: i64,
    /// `[{ feature, artifact }]`: the guard set the state is about.
    pub guards: serde_json::Value,
    pub message: Option<String>,
    pub reported_by: Option<i64>,
    /// The host's id for the report (unique per environment): a replay records nothing new.
    pub report_id: Option<String>,
    /// The host credential (a Studio broker) a host's own report came through; `None` for people.
    pub credential_id: Option<Uuid>,
    pub created_at: Timestamp,
    pub updated_at: Timestamp,
}

/// The receipt of a guard fleet member's allowed evaluation of one of the Console's own hooks
/// (`publication.approve`, `installation.install`), stored with the write it allowed (DF-7c,
/// ADR-0021). A receipt authorizes at most one write.
#[model]
pub struct ConsoleGuardReceipt {
    pub id: i64,
    pub receipt_sha256: String,
    pub organization_id: Uuid,
    pub user_id: i64,
    pub hook: String,
    /// What the write was about: the publication request, or `<tenant>/<feature>`.
    pub subject: String,
    pub member: String,
    pub trace_id: String,
    pub request_sha256: String,
    pub receipt: String,
    pub created_at: Timestamp,
    pub updated_at: Timestamp,
}
