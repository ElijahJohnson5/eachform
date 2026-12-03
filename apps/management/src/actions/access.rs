//! Who is acting, and on which organization's records. Every registry operation starts by
//! resolving its scope through a [`Member`], so ids from a path or body never select records of
//! another organization on their own.

use laravel::str::{self, Uuid};

use crate::models::{Ability, Environment, HostApplication, Membership, Role, Scope, TokenAccess, User};
use crate::support::errors::{OrNotFound, RegistryError};
use crate::support::names::Names;

/// A user acting in one organization, with their role and, for CLI tokens, the token's scopes.
#[derive(Clone, Debug)]
pub struct Member {
    pub user_id: i64,
    pub organization_id: Uuid,
    pub role: Role,
    pub token: Option<TokenGrant>,
}

/// The credential a member acts through, which can only narrow their role.
#[derive(Clone, Debug)]
pub struct TokenGrant {
    pub credential_id: Uuid,
    pub scopes: Names,
}

impl Member {
    /// The signed-in user's membership of `organization_id`; 404 for non-members.
    pub async fn of(user: &User, organization_id: Uuid) -> laravel::Result<Self> {
        let role = Membership::query()
            .filter(Membership::organization_id.eq(organization_id) & Membership::user_id.eq(user.id))
            .value(Membership::role)
            .await?
            .or_not_found()?;

        Ok(Self {
            user_id: user.id,
            organization_id,
            role,
            token: None,
        })
    }

    pub fn can(&self, ability: Ability) -> bool {
        if !self.role.allows(ability) {
            return false;
        }
        match (&self.token, Scope::for_ability(ability)) {
            (None, _) | (Some(_), TokenAccess::Open) => true,
            (Some(token), TokenAccess::Needs(scope)) => token.scopes.contains(scope.as_str()),
            (Some(_), TokenAccess::Never) => false,
        }
    }

    pub fn authorize(&self, ability: Ability) -> laravel::Result<()> {
        if self.can(ability) {
            Ok(())
        } else {
            Err(RegistryError::Forbidden("Your role or token scopes do not allow this.").into())
        }
    }

    /// An application of the member's own organization, by slug.
    pub async fn application(&self, slug: &str) -> laravel::Result<HostApplication> {
        HostApplication::query()
            .filter(HostApplication::organization_id.eq(self.organization_id) & HostApplication::slug.eq(slug))
            .first()
            .await?
            .or_missing("app")
    }

    /// An application by id, only if it belongs to the member's organization.
    pub async fn application_by_id(&self, id: Uuid) -> laravel::Result<Option<HostApplication>> {
        HostApplication::query()
            .filter(HostApplication::organization_id.eq(self.organization_id) & HostApplication::id.eq(id))
            .first()
            .await
    }

    /// An environment of one of the member's applications, by app slug and environment name.
    pub async fn environment(&self, app: &str, name: &str) -> laravel::Result<(HostApplication, Environment)> {
        let application = self.application(app).await?;
        let environment = Environment::query()
            .filter(Environment::application_id.eq(application.id) & Environment::name.eq(name))
            .first()
            .await?
            .or_missing("environment")?;

        Ok((application, environment))
    }

    pub fn actor(&self) -> Actor {
        match &self.token {
            None => Actor {
                kind: "user",
                id: self.user_id.to_string(),
            },
            Some(token) => Actor {
                kind: "user_token",
                id: format!("{}:{}", self.user_id, token.credential_id),
            },
        }
    }
}

/// Who an audit event names.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Actor {
    pub kind: &'static str,
    pub id: String,
}

impl Actor {
    pub fn credential(id: Uuid) -> Self {
        Self {
            kind: "credential",
            id: id.to_string(),
        }
    }

    /// A signed-in user acting for themselves, outside any membership (accepting an invitation).
    pub fn user(id: i64) -> Self {
        Self {
            kind: "user",
            id: id.to_string(),
        }
    }

    /// A person running a console command, by the name they gave (`--operator`).
    pub fn operator(name: &str) -> Self {
        Self {
            kind: "operator",
            id: name.to_owned(),
        }
    }

    pub fn system() -> Self {
        Self {
            kind: "system",
            id: "control-plane".to_owned(),
        }
    }
}

/// A W3C trace id (32 lower-case hex), taken from `x-trace-id` when well formed.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Trace(String);

impl Trace {
    pub fn new() -> Self {
        Self(str::uuid7().simple().to_string())
    }

    pub fn from_header(header: Option<&str>) -> Self {
        match header {
            Some(id) if id.len() == 32 && id.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f')) => {
                Self(id.to_owned())
            }
            _ => Self::new(),
        }
    }

    pub fn as_str(&self) -> &str {
        &self.0
    }
}

impl Default for Trace {
    fn default() -> Self {
        Self::new()
    }
}
