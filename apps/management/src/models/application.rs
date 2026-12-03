use laravel::model::{BelongsTo, Faker, IntoCreate, create, factory, model};
use laravel::str::Uuid;
use laravel::time::Timestamp;

use crate::models::Organization;

#[model(table = "applications")]
pub struct HostApplication {
    pub id: Uuid,
    pub organization_id: Uuid,
    pub name: String,
    pub slug: String,
    pub created_at: Timestamp,
    pub updated_at: Timestamp,

    #[belongs_to]
    pub organization: BelongsTo<Organization>,
}

#[factory(HostApplication)]
pub struct HostApplicationFactory;

impl HostApplicationFactory {
    fn definition(fake: &mut Faker) -> impl IntoCreate<HostApplication> {
        create!(HostApplication {
            organization: Organization::factory(),
            name: fake.company(),
            slug: fake.unique().slug(),
        })
    }
}
