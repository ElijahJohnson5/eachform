use laravel::auth::{Access, policy};
use laravel::model::{BelongsTo, Faker, IntoCreate, create, factory, model};
use laravel::str::Uuid;
use laravel::time::Timestamp;

use crate::models::{Ability, Membership, Organization, Role, User};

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

impl HostApplication {
    /// The contracts' app slug pattern: `^[a-z][a-z0-9-]{0,62}$`.
    pub fn is_valid_slug(slug: &str) -> bool {
        let mut chars = slug.chars();
        slug.len() <= 63
            && chars.next().is_some_and(|c| c.is_ascii_lowercase())
            && chars.all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '-')
    }
}

/// Role checks for the signed-in UI. Non-members get 404 so applications of other
/// organizations stay invisible; members without the role get 403.
#[derive(Debug)]
pub struct ApplicationPolicy;

#[policy]
impl ApplicationPolicy {
    pub async fn view(user: &User, application: &HostApplication) -> laravel::Result<Access> {
        Self::check(user, application, Ability::View).await
    }

    pub async fn register_contracts(user: &User, application: &HostApplication) -> laravel::Result<Access> {
        Self::check(user, application, Ability::RegisterContracts).await
    }

    pub async fn activate_contracts(user: &User, application: &HostApplication) -> laravel::Result<Access> {
        Self::check(user, application, Ability::ActivateContracts).await
    }

    pub async fn push_drafts(user: &User, application: &HostApplication) -> laravel::Result<Access> {
        Self::check(user, application, Ability::PushDrafts).await
    }

    pub async fn start_builds(user: &User, application: &HostApplication) -> laravel::Result<Access> {
        Self::check(user, application, Ability::StartBuilds).await
    }

    pub async fn approve(user: &User, application: &HostApplication) -> laravel::Result<Access> {
        Self::check(user, application, Ability::Approve).await
    }

    pub async fn install(user: &User, application: &HostApplication) -> laravel::Result<Access> {
        Self::check(user, application, Ability::Install).await
    }

    pub async fn manage_credentials(user: &User, application: &HostApplication) -> laravel::Result<Access> {
        Self::check(user, application, Ability::ManageCredentials).await
    }
}

impl ApplicationPolicy {
    async fn check(user: &User, application: &HostApplication, ability: Ability) -> laravel::Result<Access> {
        Ok(match Self::role(user, application).await? {
            None => Access::deny_as_not_found(),
            Some(role) if role.allows(ability) => Access::allow(),
            Some(_) => Access::deny("Your role does not allow this."),
        })
    }

    async fn role(user: &User, application: &HostApplication) -> laravel::Result<Option<Role>> {
        Membership::query()
            .filter(Membership::organization_id.eq(application.organization_id) & Membership::user_id.eq(user.id))
            .value(Membership::role)
            .await
    }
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
