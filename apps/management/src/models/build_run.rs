use laravel::model::{BelongsTo, Faker, IntoCreate, create, factory, model};
use laravel::prelude::*;
use laravel::str::Uuid;
use laravel::time::Timestamp;
use serde::{Deserialize, Serialize};

use crate::models::HostApplication;

/// Build state machine (contracts §8): queued → leased → running → succeeded | failed.
/// A lost lease goes back to queued until `max_attempts`, then expired.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, Enum)]
#[serde(rename_all = "snake_case")]
pub enum BuildStatus {
    Queued,
    Leased,
    Running,
    Succeeded,
    Failed,
    Cancelled,
    Expired,
}

impl BuildStatus {
    pub const fn is_terminal(self) -> bool {
        matches!(self, Self::Succeeded | Self::Failed | Self::Cancelled | Self::Expired)
    }

    pub const fn holds_lease(self) -> bool {
        matches!(self, Self::Leased | Self::Running)
    }
}

#[model]
pub struct BuildRun {
    pub id: Uuid,
    pub application_id: Uuid,
    #[default]
    pub status: BuildStatus,
    #[default]
    pub attempts: i64,
    pub error: Option<String>,
    pub environment_id: Option<Uuid>,
    pub feature_id: Option<Uuid>,
    pub draft_id: Option<Uuid>,
    pub contract_snapshot_id: Option<Uuid>,
    pub input_digest: Option<String>,
    #[default]
    pub max_attempts: i64,
    #[serde(skip)]
    pub lease_token_hash: Option<String>,
    pub lease_expires_at: Option<Timestamp>,
    pub worker_id: Option<String>,
    pub artifact_digest: Option<String>,
    pub report_digest: Option<String>,
    pub requested_by: Option<i64>,
    pub started_at: Option<Timestamp>,
    pub finished_at: Option<Timestamp>,
    /// Blobs uploaded (or being uploaded) under this run's leases, for the upload quota.
    #[default]
    pub upload_count: i64,
    /// Their bytes.
    #[default]
    pub upload_bytes: i64,
    /// A Studio draft build (ADR-0024): the tenant it is for, and its source (no feature draft).
    pub scope_tenant_id: Option<Uuid>,
    pub source_digest: Option<String>,
    pub created_at: Timestamp,
    pub updated_at: Timestamp,

    #[belongs_to]
    pub application: BelongsTo<HostApplication>,
}

#[factory(BuildRun)]
pub struct BuildRunFactory;

impl BuildRunFactory {
    fn definition(_fake: &mut Faker) -> impl IntoCreate<BuildRun> {
        create!(BuildRun {
            application: HostApplication::factory(),
        })
    }
}
