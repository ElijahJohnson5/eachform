//! Registry of validatable wire documents, mirroring `protocol/documents.json`.
//!
//! Names, schema files and limits are spelled out here as constants (rather than parsed at
//! runtime) so lookups cannot fail; a test asserts they equal `protocol/documents.json`.

use crate::limits::Limits;

/// A validatable wire document.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, PartialOrd, Ord)]
pub enum Document {
    /// Host contract bundle (`contract-bundle`).
    ContractBundle,
    /// Feature bundle manifest (`feature-manifest`).
    FeatureManifest,
    /// Guard invocation envelope (`guard-envelope`).
    GuardEnvelope,
    /// Pure guard output (`guard-result`).
    GuardResult,
    /// Aggregated guard outcome (`evaluation-outcome`).
    EvaluationOutcome,
    /// Reference app hook input `job.beforeComplete@1.0.0.input`.
    JobBeforeCompleteInputV1,
    /// Declarative UI tree for one feature panel (`ui-tree`).
    UiTree,
    /// Slot resolution request, host SDK → runtime (`slot-request`).
    SlotRequest,
    /// Panels for a slot, runtime → host SDK (`slot-resolution`).
    SlotResolution,
    /// Same-origin slot route response, host SDK → browser (`slot-response`).
    SlotResponse,
    /// Phase 1 local installation file (`local-installation-config`).
    LocalInstallationConfig,
    /// Unauthenticated runtime health response (`runtime-health`).
    RuntimeHealth,
    /// Collections a feature stores records in (`feature-storage`).
    FeatureStorage,
    /// One stored record (`feature-record`).
    FeatureRecord,
    /// Form submit or button press, browser → host SDK (`submit-request`).
    SubmitRequest,
    /// `200` body of the submit route, host SDK → browser (`submit-response`).
    SubmitResponse,
    /// Non-`200` body of the submit route, host SDK → browser (`submit-problem`).
    SubmitProblem,
    /// One action invocation, host SDK → host `onAudit` (`action-audit-event`).
    ActionAuditEvent,
    /// One submit route outcome, host SDK → host `onSubmitAudit` (`submit-audit-event`).
    SubmitAuditEvent,
    /// Feature source pushed as a draft revision (`source-bundle`).
    SourceBundle,
    /// Built artifact, payload `adaptive/artifact` (`artifact-descriptor`).
    ArtifactDescriptor,
    /// What a build run did (`build-report`).
    BuildReport,
    /// Desired installations of an environment, payload `adaptive/installation-snapshot` (`installation-snapshot`).
    InstallationSnapshot,
    /// Tenants with guards per hook, payload `adaptive/installation-index` (`installation-index`).
    InstallationIndex,
    /// Host-local kill switch, `adaptive.policy.json` (`kill-switch-policy`).
    KillSwitchPolicy,
    /// Runtime acknowledgement, runtime → control plane (`runtime-ack`).
    RuntimeAck,
    /// A signed payload with its key certificate (`signed-envelope`).
    SignedEnvelope,
    /// Root-signed online key, payload `adaptive/key-certificate` (`key-certificate`).
    KeyCertificate,
    /// Trusted root public keys (`trust-root`).
    TrustRoot,
    /// One public key file (`public-key`).
    PublicKey,
    /// One private key file (`signing-key`).
    SigningKey,
    /// `GET /api/v1/runtime/snapshots/latest` body (`runtime-sync-response`).
    RuntimeSyncResponse,
}

impl Document {
    /// Every document, in registry order.
    pub const ALL: [Self; 32] = [
        Self::ContractBundle,
        Self::FeatureManifest,
        Self::GuardEnvelope,
        Self::GuardResult,
        Self::EvaluationOutcome,
        Self::JobBeforeCompleteInputV1,
        Self::UiTree,
        Self::SlotRequest,
        Self::SlotResolution,
        Self::SlotResponse,
        Self::LocalInstallationConfig,
        Self::RuntimeHealth,
        Self::FeatureStorage,
        Self::FeatureRecord,
        Self::SubmitRequest,
        Self::SubmitResponse,
        Self::SubmitProblem,
        Self::ActionAuditEvent,
        Self::SubmitAuditEvent,
        Self::SourceBundle,
        Self::ArtifactDescriptor,
        Self::BuildReport,
        Self::InstallationSnapshot,
        Self::InstallationIndex,
        Self::KillSwitchPolicy,
        Self::RuntimeAck,
        Self::SignedEnvelope,
        Self::KeyCertificate,
        Self::TrustRoot,
        Self::PublicKey,
        Self::SigningKey,
        Self::RuntimeSyncResponse,
    ];

    /// Registry name, e.g. `guard-result`. Also the fixture directory name.
    #[must_use]
    pub const fn name(self) -> &'static str {
        match self {
            Self::ContractBundle => "contract-bundle",
            Self::FeatureManifest => "feature-manifest",
            Self::GuardEnvelope => "guard-envelope",
            Self::GuardResult => "guard-result",
            Self::EvaluationOutcome => "evaluation-outcome",
            Self::JobBeforeCompleteInputV1 => "job.beforeComplete@1.0.0.input",
            Self::UiTree => "ui-tree",
            Self::SlotRequest => "slot-request",
            Self::SlotResolution => "slot-resolution",
            Self::SlotResponse => "slot-response",
            Self::LocalInstallationConfig => "local-installation-config",
            Self::RuntimeHealth => "runtime-health",
            Self::FeatureStorage => "feature-storage",
            Self::FeatureRecord => "feature-record",
            Self::SubmitRequest => "submit-request",
            Self::SubmitResponse => "submit-response",
            Self::SubmitProblem => "submit-problem",
            Self::ActionAuditEvent => "action-audit-event",
            Self::SubmitAuditEvent => "submit-audit-event",
            Self::SourceBundle => "source-bundle",
            Self::ArtifactDescriptor => "artifact-descriptor",
            Self::BuildReport => "build-report",
            Self::InstallationSnapshot => "installation-snapshot",
            Self::InstallationIndex => "installation-index",
            Self::KillSwitchPolicy => "kill-switch-policy",
            Self::RuntimeAck => "runtime-ack",
            Self::SignedEnvelope => "signed-envelope",
            Self::KeyCertificate => "key-certificate",
            Self::TrustRoot => "trust-root",
            Self::PublicKey => "public-key",
            Self::SigningKey => "signing-key",
            Self::RuntimeSyncResponse => "runtime-sync-response",
        }
    }

    /// Looks a document up by registry name.
    #[must_use]
    pub fn from_name(name: &str) -> Option<Self> {
        Self::ALL.into_iter().find(|doc| doc.name() == name)
    }

    /// Schema file, relative to `protocol/schemas`.
    #[must_use]
    pub const fn schema_file(self) -> &'static str {
        match self {
            Self::ContractBundle => "contract-bundle.schema.json",
            Self::FeatureManifest => "feature-manifest.schema.json",
            Self::GuardEnvelope => "guard-envelope.schema.json",
            Self::GuardResult => "guard-result.schema.json",
            Self::EvaluationOutcome => "evaluation-outcome.schema.json",
            Self::JobBeforeCompleteInputV1 => {
                "reference/job.beforeComplete@1.0.0.input.schema.json"
            }
            Self::UiTree => "ui-tree.schema.json",
            Self::SlotRequest => "slot-request.schema.json",
            Self::SlotResolution => "slot-resolution.schema.json",
            Self::SlotResponse => "slot-response.schema.json",
            Self::LocalInstallationConfig => "local-installation-config.schema.json",
            Self::RuntimeHealth => "runtime-health.schema.json",
            Self::FeatureStorage => "feature-storage.schema.json",
            Self::FeatureRecord => "feature-record.schema.json",
            Self::SubmitRequest => "submit-request.schema.json",
            Self::SubmitResponse => "submit-response.schema.json",
            Self::SubmitProblem => "submit-problem.schema.json",
            Self::ActionAuditEvent => "action-audit-event.schema.json",
            Self::SubmitAuditEvent => "submit-audit-event.schema.json",
            Self::SourceBundle => "source-bundle.schema.json",
            Self::ArtifactDescriptor => "artifact-descriptor.schema.json",
            Self::BuildReport => "build-report.schema.json",
            Self::InstallationSnapshot => "installation-snapshot.schema.json",
            Self::InstallationIndex => "installation-index.schema.json",
            Self::KillSwitchPolicy => "kill-switch-policy.schema.json",
            Self::RuntimeAck => "runtime-ack.schema.json",
            Self::SignedEnvelope => "signed-envelope.schema.json",
            Self::KeyCertificate => "key-certificate.schema.json",
            Self::TrustRoot => "trust-root.schema.json",
            Self::PublicKey => "public-key.schema.json",
            Self::SigningKey => "signing-key.schema.json",
            Self::RuntimeSyncResponse => "runtime-sync-response.schema.json",
        }
    }

    /// Schema `$id`.
    #[must_use]
    pub fn schema_id(self) -> String {
        format!("{SCHEMA_BASE_URI}{}", self.schema_file())
    }

    /// Pre-parse limits.
    #[must_use]
    pub const fn limits(self) -> Limits {
        const KIB: usize = 1024;
        let (max_bytes, max_depth) = match self {
            Self::ContractBundle => (1024 * KIB, 64),
            Self::FeatureManifest => (64 * KIB, 16),
            Self::GuardEnvelope => (64 * KIB, 32),
            Self::GuardResult => (16 * KIB, 4),
            Self::EvaluationOutcome => (64 * KIB, 8),
            Self::JobBeforeCompleteInputV1 => (64 * KIB, 31),
            Self::UiTree => (16 * KIB, 32),
            Self::SlotRequest => (64 * KIB, 32),
            Self::SlotResolution => (512 * KIB, 64),
            Self::SlotResponse => (1024 * KIB, 64),
            Self::LocalInstallationConfig => (256 * KIB, 8),
            Self::RuntimeHealth => (4 * KIB, 4),
            Self::FeatureStorage => (64 * KIB, 32),
            Self::FeatureRecord => (72 * KIB, 32),
            Self::SubmitRequest => (16 * KIB, 16),
            Self::SubmitResponse => (1024 * KIB, 64),
            Self::SubmitProblem => (1024 * KIB, 64),
            Self::ActionAuditEvent => (8 * KIB, 4),
            Self::SubmitAuditEvent => (8 * KIB, 4),
            Self::SourceBundle => (1536 * KIB, 4),
            Self::ArtifactDescriptor => (256 * KIB, 4),
            Self::BuildReport => (1024 * KIB, 16),
            Self::InstallationSnapshot => (2048 * KIB, 6),
            Self::InstallationIndex => (1024 * KIB, 6),
            Self::KillSwitchPolicy => (64 * KIB, 4),
            Self::RuntimeAck => (8 * KIB, 4),
            Self::SignedEnvelope => (2112 * KIB, 12),
            Self::KeyCertificate => (4 * KIB, 4),
            Self::TrustRoot => (8 * KIB, 4),
            Self::PublicKey => (KIB, 2),
            Self::SigningKey => (KIB, 2),
            Self::RuntimeSyncResponse => (3200 * KIB, 13),
        };
        Limits {
            max_bytes,
            max_depth,
        }
    }
}

/// Base URI of every protocol v1 schema `$id`.
pub const SCHEMA_BASE_URI: &str = "https://adaptive.invalid/protocol/v1/";

/// Every schema file (path relative to `protocol/schemas`, contents), embedded at compile time.
pub(crate) const SCHEMA_FILES: [(&str, &str); 33] = [
    (
        "common.schema.json",
        include_str!("../../../protocol/schemas/common.schema.json"),
    ),
    (
        "contract-bundle.schema.json",
        include_str!("../../../protocol/schemas/contract-bundle.schema.json"),
    ),
    (
        "feature-manifest.schema.json",
        include_str!("../../../protocol/schemas/feature-manifest.schema.json"),
    ),
    (
        "guard-envelope.schema.json",
        include_str!("../../../protocol/schemas/guard-envelope.schema.json"),
    ),
    (
        "guard-result.schema.json",
        include_str!("../../../protocol/schemas/guard-result.schema.json"),
    ),
    (
        "evaluation-outcome.schema.json",
        include_str!("../../../protocol/schemas/evaluation-outcome.schema.json"),
    ),
    (
        "reference/job.beforeComplete@1.0.0.input.schema.json",
        include_str!(
            "../../../protocol/schemas/reference/job.beforeComplete@1.0.0.input.schema.json"
        ),
    ),
    (
        "ui-tree.schema.json",
        include_str!("../../../protocol/schemas/ui-tree.schema.json"),
    ),
    (
        "slot-request.schema.json",
        include_str!("../../../protocol/schemas/slot-request.schema.json"),
    ),
    (
        "slot-resolution.schema.json",
        include_str!("../../../protocol/schemas/slot-resolution.schema.json"),
    ),
    (
        "slot-response.schema.json",
        include_str!("../../../protocol/schemas/slot-response.schema.json"),
    ),
    (
        "local-installation-config.schema.json",
        include_str!("../../../protocol/schemas/local-installation-config.schema.json"),
    ),
    (
        "runtime-health.schema.json",
        include_str!("../../../protocol/schemas/runtime-health.schema.json"),
    ),
    (
        "feature-storage.schema.json",
        include_str!("../../../protocol/schemas/feature-storage.schema.json"),
    ),
    (
        "feature-record.schema.json",
        include_str!("../../../protocol/schemas/feature-record.schema.json"),
    ),
    (
        "submit-request.schema.json",
        include_str!("../../../protocol/schemas/submit-request.schema.json"),
    ),
    (
        "submit-response.schema.json",
        include_str!("../../../protocol/schemas/submit-response.schema.json"),
    ),
    (
        "submit-problem.schema.json",
        include_str!("../../../protocol/schemas/submit-problem.schema.json"),
    ),
    (
        "action-audit-event.schema.json",
        include_str!("../../../protocol/schemas/action-audit-event.schema.json"),
    ),
    (
        "submit-audit-event.schema.json",
        include_str!("../../../protocol/schemas/submit-audit-event.schema.json"),
    ),
    (
        "source-bundle.schema.json",
        include_str!("../../../protocol/schemas/source-bundle.schema.json"),
    ),
    (
        "artifact-descriptor.schema.json",
        include_str!("../../../protocol/schemas/artifact-descriptor.schema.json"),
    ),
    (
        "build-report.schema.json",
        include_str!("../../../protocol/schemas/build-report.schema.json"),
    ),
    (
        "installation-snapshot.schema.json",
        include_str!("../../../protocol/schemas/installation-snapshot.schema.json"),
    ),
    (
        "installation-index.schema.json",
        include_str!("../../../protocol/schemas/installation-index.schema.json"),
    ),
    (
        "kill-switch-policy.schema.json",
        include_str!("../../../protocol/schemas/kill-switch-policy.schema.json"),
    ),
    (
        "runtime-ack.schema.json",
        include_str!("../../../protocol/schemas/runtime-ack.schema.json"),
    ),
    (
        "signed-envelope.schema.json",
        include_str!("../../../protocol/schemas/signed-envelope.schema.json"),
    ),
    (
        "key-certificate.schema.json",
        include_str!("../../../protocol/schemas/key-certificate.schema.json"),
    ),
    (
        "trust-root.schema.json",
        include_str!("../../../protocol/schemas/trust-root.schema.json"),
    ),
    (
        "public-key.schema.json",
        include_str!("../../../protocol/schemas/public-key.schema.json"),
    ),
    (
        "signing-key.schema.json",
        include_str!("../../../protocol/schemas/signing-key.schema.json"),
    ),
    (
        "runtime-sync-response.schema.json",
        include_str!("../../../protocol/schemas/runtime-sync-response.schema.json"),
    ),
];

/// Schema file paths embedded in this crate, relative to `protocol/schemas`.
#[must_use]
pub fn embedded_schema_files() -> Vec<&'static str> {
    SCHEMA_FILES.iter().map(|(path, _)| *path).collect()
}
