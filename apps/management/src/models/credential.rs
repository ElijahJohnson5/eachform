use laravel::model::model;
use laravel::prelude::*;
use laravel::str::Uuid;
use laravel::time::Timestamp;
use serde::{Deserialize, Serialize};

use crate::models::Ability;
use crate::support::names::Names;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, Enum)]
#[serde(rename_all = "snake_case")]
pub enum CredentialKind {
    /// A CLI or CI token bound to one user and organization, never wider than the user's role.
    UserToken,
    /// A runtime sidecar's sync credential, bound to one environment.
    Runtime,
    /// The platform build worker's lease credential.
    BuildWorker,
    /// A host backend's Studio credential for one environment.
    StudioBroker,
}

impl CredentialKind {
    pub const fn token_prefix(self) -> &'static str {
        match self {
            Self::UserToken => "efm_u_",
            Self::Runtime => "efm_r_",
            Self::BuildWorker => "efm_b_",
            Self::StudioBroker => "efm_sb_",
        }
    }

    /// The only scopes a credential of this kind may carry.
    pub const fn allowed_scopes(self) -> &'static [Scope] {
        match self {
            Self::UserToken => &[
                Scope::ContractsWrite,
                Scope::DraftsWrite,
                Scope::BuildsWrite,
                Scope::ReleasesApprove,
                Scope::InstallationsWrite,
                Scope::AppsWrite,
            ],
            Self::Runtime => &[Scope::RuntimeSync],
            Self::BuildWorker => &[Scope::BuildLease],
            Self::StudioBroker => &[Scope::StudioExchange, Scope::GuardRolloutsReport],
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub enum Scope {
    #[serde(rename = "contracts:write")]
    ContractsWrite,
    #[serde(rename = "drafts:write")]
    DraftsWrite,
    #[serde(rename = "builds:write")]
    BuildsWrite,
    #[serde(rename = "releases:approve")]
    ReleasesApprove,
    #[serde(rename = "installations:write")]
    InstallationsWrite,
    #[serde(rename = "runtime:sync")]
    RuntimeSync,
    #[serde(rename = "build:lease")]
    BuildLease,
    #[serde(rename = "studio:exchange")]
    StudioExchange,
    /// Creating apps and test environments and opting tenants in to Studio (owners; E7-d).
    #[serde(rename = "apps:write")]
    AppsWrite,
    /// A host's own guard-rollout reports for its one environment (ADR-0021 amendment).
    #[serde(rename = "guard-rollouts:report")]
    GuardRolloutsReport,
}

impl Scope {
    pub const ALL: [Self; 10] = [
        Self::ContractsWrite,
        Self::DraftsWrite,
        Self::BuildsWrite,
        Self::ReleasesApprove,
        Self::InstallationsWrite,
        Self::RuntimeSync,
        Self::BuildLease,
        Self::StudioExchange,
        Self::AppsWrite,
        Self::GuardRolloutsReport,
    ];

    pub const fn as_str(self) -> &'static str {
        match self {
            Self::ContractsWrite => "contracts:write",
            Self::DraftsWrite => "drafts:write",
            Self::BuildsWrite => "builds:write",
            Self::ReleasesApprove => "releases:approve",
            Self::InstallationsWrite => "installations:write",
            Self::RuntimeSync => "runtime:sync",
            Self::BuildLease => "build:lease",
            Self::StudioExchange => "studio:exchange",
            Self::AppsWrite => "apps:write",
            Self::GuardRolloutsReport => "guard-rollouts:report",
        }
    }

    pub fn parse(scope: &str) -> Option<Self> {
        Self::ALL.into_iter().find(|candidate| candidate.as_str() == scope)
    }

    /// What a user token needs for an ability. Tokens never administer credentials; that stays
    /// in the signed-in UI. `apps:write` lets an owner's token create apps and environments.
    pub const fn for_ability(ability: Ability) -> TokenAccess {
        match ability {
            Ability::View => TokenAccess::Open,
            Ability::RegisterContracts | Ability::ActivateContracts => TokenAccess::Needs(Self::ContractsWrite),
            Ability::PushDrafts => TokenAccess::Needs(Self::DraftsWrite),
            Ability::StartBuilds => TokenAccess::Needs(Self::BuildsWrite),
            Ability::Approve => TokenAccess::Needs(Self::ReleasesApprove),
            Ability::Install => TokenAccess::Needs(Self::InstallationsWrite),
            Ability::ManageEnvironments => TokenAccess::Needs(Self::AppsWrite),
            Ability::ManageCredentials => TokenAccess::Never,
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum TokenAccess {
    Open,
    Needs(Scope),
    Never,
}

/// A bearer credential. Only the SHA-256 of the token is stored; the token is shown once.
#[model]
pub struct Credential {
    pub id: Uuid,
    pub kind: CredentialKind,
    pub organization_id: Option<Uuid>,
    pub user_id: Option<i64>,
    pub environment_id: Option<Uuid>,
    pub name: String,
    #[serde(skip)]
    pub token_hash: String,
    pub prefix: String,
    pub scopes: Names,
    pub expires_at: Option<Timestamp>,
    pub revoked_at: Option<Timestamp>,
    pub last_used_at: Option<Timestamp>,
    pub created_by: Option<i64>,
    pub created_at: Timestamp,
    pub updated_at: Timestamp,
}

impl Credential {
    pub fn has_scope(&self, scope: Scope) -> bool {
        self.scopes.contains(scope.as_str())
    }

    pub fn is_usable(&self) -> bool {
        self.revoked_at.is_none()
            && self
                .expires_at
                .is_none_or(|expires| expires > laravel::now().timestamp())
    }
}
