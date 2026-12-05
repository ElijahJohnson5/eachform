use laravel::model::model;
use laravel::str::Uuid;
use laravel::time::Timestamp;

use crate::support::names::Names;

/// A content-addressed object in the blob store (`blobs/sha256/<hex>`).
#[model]
pub struct Blob {
    #[key]
    pub digest: String,
    pub size: i64,
    pub created_at: Timestamp,
    pub updated_at: Timestamp,
}

/// A blob the build worker uploaded under one build's lease.
#[model]
pub struct BuildRunBlob {
    pub id: i64,
    pub build_run_id: Uuid,
    pub digest: String,
    pub size: i64,
    pub created_at: Timestamp,
    pub updated_at: Timestamp,
}

/// A re-signature of an approved artifact under a newer online certificate (append-only). The
/// newest one is the envelope runtimes are served; the approval envelope stays on the artifact.
#[model]
pub struct ArtifactSignature {
    pub id: i64,
    pub artifact_id: Uuid,
    pub envelope_digest: String,
    pub key_id: String,
    pub not_after: i64,
    pub created_at: Timestamp,
    pub updated_at: Timestamp,
}

/// A built feature revision, identified by the digest of its descriptor. Immutable apart from
/// its one-time approval, which binds the publisher to exactly this digest.
#[model]
pub struct Artifact {
    pub id: Uuid,
    pub digest: String,
    pub application_id: Uuid,
    pub feature_id: Uuid,
    pub build_run_id: Uuid,
    pub version: String,
    pub source_digest: String,
    pub contract_digest: String,
    pub descriptor: serde_json::Value,
    pub manifest: serde_json::Value,
    pub collections: Names,
    pub approved_by: Option<i64>,
    pub approved_at: Option<Timestamp>,
    pub envelope_digest: Option<String>,
    /// The one tenant a Studio draft build is for (ADR-0024); `None` for provider builds.
    pub scope_tenant_id: Option<Uuid>,
    pub created_at: Timestamp,
    pub updated_at: Timestamp,
}

impl Artifact {
    pub const fn is_approved(&self) -> bool {
        self.approved_at.is_some() && self.envelope_digest.is_some()
    }

    /// The permissions the manifest requests; installation grants must be a subset.
    pub fn requested_permissions(&self) -> Names {
        Names::new(
            self.manifest["permissions"]
                .as_array()
                .into_iter()
                .flatten()
                .filter_map(|permission| permission.as_str()),
        )
    }

    /// The hooks the feature guards, for the installation index.
    pub fn hooks(&self) -> Names {
        Names::new(
            self.manifest["logic"]
                .as_object()
                .into_iter()
                .flat_map(|logic| logic.keys().map(String::as_str)),
        )
    }
}

/// One file of an artifact (and the build report), for routing runtime blob downloads.
#[model]
pub struct ArtifactFile {
    pub id: i64,
    pub artifact_id: Uuid,
    pub path: String,
    pub digest: String,
    pub size: i64,
}
