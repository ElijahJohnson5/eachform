use laravel::model::{BelongsTo, Faker, IntoCreate, create, factory, model};
use laravel::str::Uuid;
use laravel::time::Timestamp;

use crate::models::HostApplication;

/// Leases shorter than an hour are refused outside test environments (ADR-0008)...
pub const MIN_LEASE_SECONDS: i64 = 3_600;
pub const MIN_TEST_LEASE_SECONDS: i64 = 60;
pub const MAX_LEASE_SECONDS: i64 = 30 * 86_400;
pub const DEFAULT_LEASE_SECONDS: i64 = 86_400;

#[model]
pub struct Environment {
    pub id: Uuid,
    pub application_id: Uuid,
    pub name: String,
    #[default]
    pub lease_seconds: i64,
    #[default]
    pub is_test: bool,
    #[default]
    pub last_generation: i64,
    pub active_contract_id: Option<Uuid>,
    pub created_at: Timestamp,
    pub updated_at: Timestamp,

    #[belongs_to]
    pub application: BelongsTo<HostApplication>,
}

impl Environment {
    pub const fn is_valid_lease(seconds: i64, is_test: bool) -> bool {
        let min = if is_test {
            MIN_TEST_LEASE_SECONDS
        } else {
            MIN_LEASE_SECONDS
        };
        seconds >= min && seconds <= MAX_LEASE_SECONDS
    }

    /// The contracts' environment name pattern: `^[a-z][a-z0-9-]*$`, at most 32 characters.
    pub fn is_valid_name(name: &str) -> bool {
        let mut chars = name.chars();
        name.len() <= 32
            && chars.next().is_some_and(|c| c.is_ascii_lowercase())
            && chars.all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '-')
    }
}

#[factory(Environment)]
pub struct EnvironmentFactory;

impl EnvironmentFactory {
    fn definition(_fake: &mut Faker) -> impl IntoCreate<Environment> {
        create!(Environment {
            application: HostApplication::factory(),
            name: "development",
        })
    }
}
