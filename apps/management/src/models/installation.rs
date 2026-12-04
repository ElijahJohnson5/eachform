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
    pub created_at: Timestamp,
    pub updated_at: Timestamp,
}
