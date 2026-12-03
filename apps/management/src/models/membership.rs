use laravel::model::{BelongsTo, Faker, IntoCreate, create, factory, model};
use laravel::prelude::*;
use laravel::str::Uuid;
use laravel::time::Timestamp;
use serde::{Deserialize, Serialize};

use crate::models::{Organization, User};

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, Enum)]
#[serde(rename_all = "snake_case")]
pub enum Role {
    Owner,
    Engineer,
    Publisher,
    Viewer,
}

/// What a member may do in their organization. Credentials narrow this further with scopes.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Ability {
    View,
    RegisterContracts,
    ActivateContracts,
    PushDrafts,
    StartBuilds,
    Approve,
    Install,
    ManageCredentials,
    ManageEnvironments,
}

impl Role {
    /// Engineers author and build; publishers approve, install and activate; owners do both.
    pub const fn allows(self, ability: Ability) -> bool {
        match self {
            Self::Owner => true,
            Self::Engineer => matches!(
                ability,
                Ability::View | Ability::RegisterContracts | Ability::PushDrafts | Ability::StartBuilds
            ),
            Self::Publisher => matches!(
                ability,
                Ability::View | Ability::ActivateContracts | Ability::Approve | Ability::Install
            ),
            Self::Viewer => matches!(ability, Ability::View),
        }
    }
}

#[model]
pub struct Membership {
    pub id: i64,
    pub organization_id: Uuid,
    pub user_id: i64,
    pub role: Role,
    pub created_at: Timestamp,
    pub updated_at: Timestamp,

    #[belongs_to]
    pub organization: BelongsTo<Organization>,
    #[belongs_to]
    pub user: BelongsTo<User>,
}

#[factory(Membership)]
pub struct MembershipFactory;

impl MembershipFactory {
    fn definition(_fake: &mut Faker) -> impl IntoCreate<Membership> {
        create!(Membership {
            organization: Organization::factory(),
            user: User::factory(),
            role: Role::Engineer,
        })
    }
}
