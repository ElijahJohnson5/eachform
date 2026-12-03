use laravel::auth::{Access, policy};
use laravel::model::{Faker, IntoCreate, create, factory, model};
use laravel::str::Uuid;
use laravel::time::Timestamp;

use crate::models::{Membership, User};

#[model]
pub struct Organization {
    pub id: Uuid,
    pub name: String,
    pub slug: String,
    pub created_at: Timestamp,
    pub updated_at: Timestamp,
}

#[derive(Debug)]
pub struct OrganizationPolicy;

#[policy]
impl OrganizationPolicy {
    pub async fn view(user: &User, organization: &Organization) -> laravel::Result<Access> {
        if Self::is_member(user, organization).await? {
            return Ok(Access::allow());
        }

        Ok(Access::deny_as_not_found())
    }
}

impl OrganizationPolicy {
    async fn is_member(user: &User, organization: &Organization) -> laravel::Result<bool> {
        Membership::query()
            .filter(Membership::organization_id.eq(organization.id) & Membership::user_id.eq(user.id))
            .exists()
            .await
    }
}

#[factory(Organization)]
pub struct OrganizationFactory;

impl OrganizationFactory {
    fn definition(fake: &mut Faker) -> impl IntoCreate<Organization> {
        create!(Organization {
            name: fake.company(),
            slug: fake.unique().slug(),
        })
    }
}
