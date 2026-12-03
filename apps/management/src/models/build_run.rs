use laravel::model::{BelongsTo, Faker, IntoCreate, create, factory, model};
use laravel::prelude::*;
use laravel::str::Uuid;
use laravel::time::Timestamp;
use serde::{Deserialize, Serialize};

use crate::models::HostApplication;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, Enum)]
#[serde(rename_all = "snake_case")]
pub enum BuildStatus {
    Queued,
    Running,
    Succeeded,
    Failed,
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
