//! Helpers for the signed-in management UI (Inertia pages under `/orgs/{org}`).
//!
//! Every page and form resolves the organization from the path slug and the signed-in user's
//! membership through [`Member`], so a non-member gets 404 whether or not the organization
//! exists, and every action is authorized by the domain service it calls. The abilities sent to
//! the page only decide which controls are shown; the server refuses the rest anyway.

use laravel::validation::InvalidInput;
use serde::Serialize;

use crate::actions::access::Member;
use crate::eachform::guards::GuardRefused;
use crate::models::{Ability, Environment, HostApplication, Organization, Role, User};
use crate::support::errors::{OrNotFound, Refusal, RegistryError};

/// The signed-in user acting in the organization named by the path.
pub async fn member(user: &User, organization: &str) -> laravel::Result<(Member, Organization)> {
    let organization = Organization::first_where(Organization::slug.eq(organization))
        .await?
        .or_not_found()?;
    let member = Member::of(user, organization.id).await?;
    Ok((member, organization))
}

/// What every organization page receives: who the user is in it and what they may do.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OrgContext {
    pub slug: String,
    pub name: String,
    pub role: Role,
    pub can: Abilities,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Abilities {
    pub register_contracts: bool,
    pub activate_contracts: bool,
    pub push_drafts: bool,
    pub start_builds: bool,
    pub approve: bool,
    pub install: bool,
    pub manage_credentials: bool,
    pub manage_environments: bool,
    pub manage_members: bool,
}

pub fn context(member: &Member, organization: &Organization) -> OrgContext {
    OrgContext {
        slug: organization.slug.clone(),
        name: organization.name.clone(),
        role: member.role,
        can: Abilities {
            register_contracts: member.can(Ability::RegisterContracts),
            activate_contracts: member.can(Ability::ActivateContracts),
            push_drafts: member.can(Ability::PushDrafts),
            start_builds: member.can(Ability::StartBuilds),
            approve: member.can(Ability::Approve),
            install: member.can(Ability::Install),
            manage_credentials: member.can(Ability::ManageCredentials),
            manage_environments: member.can(Ability::ManageEnvironments),
            manage_members: member.role == Role::Owner,
        },
    }
}

/// An application as pages show it.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AppRef {
    pub slug: String,
    pub name: String,
}

impl From<&HostApplication> for AppRef {
    fn from(application: &HostApplication) -> Self {
        Self {
            slug: application.slug.clone(),
            name: application.name.clone(),
        }
    }
}

/// An environment as pages show it.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct EnvironmentRef {
    pub name: String,
    pub is_test: bool,
    pub lease_seconds: i64,
    pub last_generation: i64,
}

impl From<&Environment> for EnvironmentRef {
    fn from(environment: &Environment) -> Self {
        Self {
            name: environment.name.clone(),
            is_test: environment.is_test,
            lease_seconds: environment.lease_seconds,
            last_generation: environment.last_generation,
        }
    }
}

/// Turns a domain refusal of the submitted input (409, 413, 422, and 503 when signing is not
/// configured) into a form error on `field`, so Inertia shows it next to the form. 403, 404 and
/// server errors pass through unchanged.
pub fn on_field<T>(result: laravel::Result<T>, field: &str) -> laravel::Result<T> {
    result.map_err(|error| {
        let message = match error.downcast_ref::<RegistryError>() {
            Some(
                RegistryError::Invalid(message) | RegistryError::Conflict(message) | RegistryError::TooLarge(message),
            ) => message.clone(),
            Some(RegistryError::Unavailable(message)) => (*message).to_owned(),
            _ => match (error.downcast_ref::<Refusal>(), error.downcast_ref::<GuardRefused>()) {
                (Some(refusal), _) => refusal.message.clone(),
                (None, Some(refused)) => refused.problem().message.clone(),
                (None, None) => return error,
            },
        };
        let mut errors = InvalidInput::new();
        errors.add(field, message);
        errors.into()
    })
}
