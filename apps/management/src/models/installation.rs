use laravel::model::model;
use laravel::prelude::*;
use laravel::str::Uuid;
use laravel::time::Timestamp;
use serde::{Deserialize, Serialize};

use crate::support::names::{CollectionOperations, Names};

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, Enum)]
#[serde(rename_all = "snake_case")]
pub enum DesiredState {
    Enabled,
    Disabled,
}

/// Who turned an installation off (ADR-0043): the tenant's own admin in Studio, or the provider.
/// A provider's turn-off is a kill switch only the provider undoes.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, Enum)]
#[serde(rename_all = "snake_case")]
pub enum TurnedOffBy {
    Tenant,
    Provider,
}

/// Desired state of one feature for one mapped tenant, and what runtimes last reported.
#[model]
pub struct Installation {
    pub id: Uuid,
    pub environment_id: Uuid,
    pub tenant_id: Uuid,
    pub feature_id: Uuid,
    pub artifact_id: Uuid,
    pub previous_artifact_id: Option<Uuid>,
    pub grants: Names,
    pub collections: Names,
    pub collection_operations: CollectionOperations,
    pub desired_state: DesiredState,
    pub observed_generation: Option<i64>,
    pub observed_artifact_digest: Option<String>,
    pub observed_at: Option<Timestamp>,
    /// Who turned it off, when and as whom (the tenant actor's hashed id or the provider user's
    /// id); all `None` while it is enabled.
    pub turned_off_by: Option<TurnedOffBy>,
    pub turned_off_at: Option<Timestamp>,
    pub turned_off_actor: Option<String>,
    pub created_at: Timestamp,
    pub updated_at: Timestamp,
}
