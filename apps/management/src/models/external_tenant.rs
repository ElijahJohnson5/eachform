use laravel::model::{BelongsTo, Faker, IntoCreate, create, factory, model};
use laravel::str::Uuid;
use laravel::time::Timestamp;

use crate::models::Environment;

/// An explicit mapping of a host tenant into an environment; nothing installs for unmapped tenants.
#[model]
pub struct ExternalTenant {
    pub id: Uuid,
    pub environment_id: Uuid,
    pub external_id: String,
    pub name: Option<String>,
    #[default]
    pub studio_enabled: bool,
    pub created_at: Timestamp,
    pub updated_at: Timestamp,

    #[belongs_to]
    pub environment: BelongsTo<Environment>,
}

impl ExternalTenant {
    /// The protocol's opaque id pattern: `^[A-Za-z0-9][A-Za-z0-9._:@|/+=-]*$`, at most 128 characters.
    pub fn is_valid_external_id(id: &str) -> bool {
        id.len() <= 128
            && id.starts_with(|c: char| c.is_ascii_alphanumeric())
            && id.chars().all(|c| c.is_ascii_alphanumeric() || "._:@|/+=-".contains(c))
    }
}

#[factory(ExternalTenant)]
pub struct ExternalTenantFactory;

impl ExternalTenantFactory {
    fn definition(fake: &mut Faker) -> impl IntoCreate<ExternalTenant> {
        create!(ExternalTenant {
            environment: Environment::factory(),
            external_id: fake.unique().slug(),
        })
    }
}
