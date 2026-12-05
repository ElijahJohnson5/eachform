//! Bearer credentials (spec §8): CLI tokens bound to a user, runtime credentials bound to one
//! environment, Studio brokers bound to one environment, and platform build workers.
//!
//! Tokens are 44 random alphanumerics (~262 bits) from the OS CSPRNG. Only their SHA-256 is
//! stored: with that much entropy a slow password hash adds nothing, and a fast hash lets the
//! lookup use a unique index. The hash is compared again in constant time after the lookup.

use laravel::model::{create, update};
use laravel::str::{self, Uuid};
use laravel::time::{Dates, Timestamp, ToSpan};
use serde_json::json;

use crate::actions::access::{Actor, Member, TokenGrant, Trace};
use crate::actions::audit;
use crate::models::{Ability, Credential, CredentialKind, Environment, Membership, Scope};
use crate::support::digest;
use crate::support::errors::{OrNotFound, RegistryError};
use crate::support::names::Names;

pub const DEFAULT_TOKEN_DAYS: i64 = 90;
/// The platform build-worker credential leases every organization's builds and receives their
/// source and contracts, so operators issue it for a short time (security review P3X-11).
pub const DEFAULT_BUILD_WORKER_DAYS: i64 = 30;
pub const MAX_BUILD_WORKER_DAYS: i64 = 90;
pub const MAX_TOKEN_DAYS: i64 = 365;
const MAX_TOKEN_LENGTH: usize = 128;

/// A freshly minted credential and its token, which is shown once and never stored.
#[derive(Debug)]
pub struct Issued {
    pub credential: Credential,
    pub token: String,
}

/// Mints a CLI token for the member. Its scopes can only narrow the member's role.
pub async fn issue_user_token(
    member: &Member,
    trace: &Trace,
    name: &str,
    scopes: &[String],
    days: Option<i64>,
) -> laravel::Result<Issued> {
    if member.token.is_some() {
        return Err(RegistryError::Forbidden("Tokens cannot mint tokens.").into());
    }
    let scopes = parse_scopes(CredentialKind::UserToken, scopes)?;
    let days = days.unwrap_or(DEFAULT_TOKEN_DAYS);
    if !(1..=MAX_TOKEN_DAYS).contains(&days) {
        return Err(RegistryError::invalid(format!(
            "Tokens last 1 to {MAX_TOKEN_DAYS} days."
        )));
    }
    let expires_at = laravel::now().plus(days.days()).timestamp();

    mint(
        CredentialKind::UserToken,
        name,
        scopes,
        Some(expires_at),
        Scoped {
            organization_id: Some(member.organization_id),
            user_id: Some(member.user_id),
            environment_id: None,
        },
        Some(member.user_id),
        &member.actor(),
        trace,
    )
    .await
}

/// Mints a runtime sync credential for one environment (owners only).
pub async fn issue_runtime(
    member: &Member,
    trace: &Trace,
    environment: &Environment,
    name: &str,
) -> laravel::Result<Issued> {
    member.authorize(Ability::ManageCredentials)?;
    member
        .application_by_id(environment.application_id)
        .await?
        .or_not_found()?;

    mint(
        CredentialKind::Runtime,
        name,
        Names::new([Scope::RuntimeSync.as_str()]),
        None,
        Scoped {
            organization_id: Some(member.organization_id),
            user_id: None,
            environment_id: Some(environment.id),
        },
        Some(member.user_id),
        &member.actor(),
        trace,
    )
    .await
}

/// Mints a Studio broker credential for one environment (owners only).
pub async fn issue_studio_broker(
    member: &Member,
    trace: &Trace,
    environment: &Environment,
    name: &str,
) -> laravel::Result<Issued> {
    issue_host_broker(member, trace, environment, name, false).await
}

/// Mints a Studio broker for one environment that, with `guard_reports`, may also report the
/// host's guard rollouts for that environment (ADR-0021 amendment; owners only).
pub async fn issue_host_broker(
    member: &Member,
    trace: &Trace,
    environment: &Environment,
    name: &str,
    guard_reports: bool,
) -> laravel::Result<Issued> {
    member.authorize(Ability::ManageCredentials)?;
    member
        .application_by_id(environment.application_id)
        .await?
        .or_not_found()?;
    let scopes = if guard_reports {
        Names::new([Scope::StudioExchange.as_str(), Scope::GuardRolloutsReport.as_str()])
    } else {
        Names::new([Scope::StudioExchange.as_str()])
    };

    mint(
        CredentialKind::StudioBroker,
        name,
        scopes,
        None,
        Scoped {
            organization_id: Some(member.organization_id),
            user_id: None,
            environment_id: Some(environment.id),
        },
        Some(member.user_id),
        &member.actor(),
        trace,
    )
    .await
}

/// The Studio broker credentials of an environment, newest first.
pub async fn studio_brokers(environment: &Environment) -> laravel::Result<Vec<Credential>> {
    Credential::query()
        .filter(Credential::kind.eq(CredentialKind::StudioBroker) & Credential::environment_id.eq(environment.id))
        .order_by(Credential::created_at.desc())
        .limit(200)
        .get()
        .await
}

/// Mints the platform build-worker credential. Only operators (console) do this.
pub async fn issue_build_worker(trace: &Trace, name: &str) -> laravel::Result<Issued> {
    mint(
        CredentialKind::BuildWorker,
        name,
        Names::new([Scope::BuildLease.as_str()]),
        None,
        Scoped::default(),
        None,
        &Actor::system(),
        trace,
    )
    .await
}

/// Mints a platform build-worker credential for an operator (console `build-worker:issue`),
/// valid for `days` (default [`DEFAULT_BUILD_WORKER_DAYS`], at most [`MAX_BUILD_WORKER_DAYS`]).
pub async fn issue_build_worker_for(
    operator: &Actor,
    trace: &Trace,
    name: &str,
    days: Option<i64>,
) -> laravel::Result<Issued> {
    let days = days.unwrap_or(DEFAULT_BUILD_WORKER_DAYS);
    if !(1..=MAX_BUILD_WORKER_DAYS).contains(&days) {
        return Err(RegistryError::invalid(format!(
            "Build-worker credentials last 1 to {MAX_BUILD_WORKER_DAYS} days."
        )));
    }
    let expires_at = laravel::now().plus(days.days()).timestamp();
    mint(
        CredentialKind::BuildWorker,
        name,
        Names::new([Scope::BuildLease.as_str()]),
        Some(expires_at),
        Scoped::default(),
        None,
        operator,
        trace,
    )
    .await
}

/// Every platform build-worker credential, newest first.
pub async fn build_workers() -> laravel::Result<Vec<Credential>> {
    Credential::query()
        .filter(Credential::kind.eq(CredentialKind::BuildWorker))
        .order_by(Credential::created_at.desc())
        .get()
        .await
}

/// Revokes a platform build-worker credential by id or token prefix (operators only: worker
/// credentials belong to no organization, so [`revoke`] cannot reach them).
pub async fn revoke_build_worker(operator: &Actor, trace: &Trace, id_or_prefix: &str) -> laravel::Result<Credential> {
    let matches: Vec<Credential> = build_workers()
        .await?
        .into_iter()
        .filter(|c| c.id.to_string() == id_or_prefix || c.prefix == id_or_prefix)
        .collect();
    let mut credential = match <[Credential; 1]>::try_from(matches) {
        Ok([credential]) => credential,
        Err(matches) if matches.is_empty() => return Err(RegistryError::not_found()),
        Err(_) => return Err(RegistryError::conflict("Several credentials match; give the id.")),
    };
    if credential.revoked_at.is_some() {
        return Ok(credential);
    }
    laravel::db::transaction(async |_| {
        update!(credential {
            revoked_at: laravel::now().timestamp()
        })
        .await?;
        audit::record(
            operator,
            trace,
            audit::Change {
                action: "credential.revoked",
                subject_type: "credential",
                subject_id: credential.id.to_string(),
                current: Some(json!({ "kind": credential.kind, "prefix": credential.prefix })),
                ..Default::default()
            },
        )
        .await?;
        Ok(())
    })
    .await?;
    Ok(credential)
}

/// Revokes a credential of the member's organization: their own tokens, or any credential for
/// owners.
pub async fn revoke(member: &Member, trace: &Trace, id: Uuid) -> laravel::Result<Credential> {
    let mut credential = Credential::query()
        .filter(Credential::id.eq(id) & Credential::organization_id.eq(member.organization_id))
        .first()
        .await?
        .or_not_found()?;
    if credential.user_id != Some(member.user_id) {
        member.authorize(Ability::ManageCredentials)?;
    }
    if credential.revoked_at.is_some() {
        return Ok(credential);
    }

    laravel::db::transaction(async |_| {
        update!(credential {
            revoked_at: laravel::now().timestamp()
        })
        .await?;
        audit::record(
            &member.actor(),
            trace,
            audit::Change {
                action: "credential.revoked",
                subject_type: "credential",
                subject_id: credential.id.to_string(),
                organization_id: credential.organization_id,
                environment_id: credential.environment_id,
                current: Some(json!({ "kind": credential.kind, "prefix": credential.prefix })),
                ..Default::default()
            },
        )
        .await?;
        Ok(())
    })
    .await?;

    Ok(credential)
}

/// Resolves a bearer token to a live credential; anything else is 401.
pub async fn authenticate(token: &str) -> laravel::Result<Credential> {
    if token.is_empty() || token.len() > MAX_TOKEN_LENGTH {
        return Err(RegistryError::Unauthenticated.into());
    }
    let hash = digest::secret_hash(token);
    let mut credential = Credential::first_where(Credential::token_hash.eq(hash.as_str()))
        .await?
        .ok_or(RegistryError::Unauthenticated)?;
    if !digest::constant_time_eq(&credential.token_hash, &hash) || !credential.is_usable() {
        return Err(RegistryError::Unauthenticated.into());
    }

    let now = laravel::now().timestamp();
    let stale = credential
        .last_used_at
        .is_none_or(|used| now.as_second() - used.as_second() >= 60);
    if stale {
        update!(credential { last_used_at: now }).await?;
    }

    Ok(credential)
}

/// The member a user token acts as: its user's current role, narrowed by the token's scopes.
pub async fn member_of(credential: &Credential) -> laravel::Result<Member> {
    let (Some(user_id), Some(organization_id), CredentialKind::UserToken) =
        (credential.user_id, credential.organization_id, credential.kind)
    else {
        return Err(RegistryError::Forbidden("This credential cannot use this endpoint.").into());
    };
    let role = Membership::query()
        .filter(Membership::organization_id.eq(organization_id) & Membership::user_id.eq(user_id))
        .value(Membership::role)
        .await?
        .ok_or(RegistryError::Unauthenticated)?;

    Ok(Member {
        user_id,
        organization_id,
        role,
        token: Some(TokenGrant {
            credential_id: credential.id,
            scopes: credential.scopes.clone(),
        }),
    })
}

#[derive(Debug, Default)]
struct Scoped {
    organization_id: Option<Uuid>,
    user_id: Option<i64>,
    environment_id: Option<Uuid>,
}

fn parse_scopes(kind: CredentialKind, scopes: &[String]) -> laravel::Result<Names> {
    for scope in scopes {
        let allowed = Scope::parse(scope).is_some_and(|scope| kind.allowed_scopes().contains(&scope));
        if !allowed {
            return Err(RegistryError::invalid(format!(
                "Unknown or disallowed scope: {scope:.40}"
            )));
        }
    }
    if scopes.is_empty() {
        return Err(RegistryError::invalid("A token needs at least one scope."));
    }
    Ok(Names::new(scopes.iter().cloned()))
}

#[allow(clippy::too_many_arguments)]
async fn mint(
    kind: CredentialKind,
    name: &str,
    scopes: Names,
    expires_at: Option<Timestamp>,
    scoped: Scoped,
    created_by: Option<i64>,
    actor: &Actor,
    trace: &Trace,
) -> laravel::Result<Issued> {
    let name = name.trim();
    if name.is_empty() || name.len() > 100 {
        return Err(RegistryError::invalid(
            "A credential needs a name of up to 100 characters.",
        ));
    }

    let token = format!("{}{}", kind.token_prefix(), str::random(44));
    let prefix: String = token.chars().take(12).collect();

    laravel::db::transaction(async |_| {
        let credential = create!(Credential {
            kind,
            organization_id: scoped.organization_id,
            user_id: scoped.user_id,
            environment_id: scoped.environment_id,
            name,
            token_hash: digest::secret_hash(&token),
            prefix: prefix.as_str(),
            scopes: scopes.clone(),
            expires_at,
            created_by,
        })
        .await?;

        audit::record(
            actor,
            trace,
            audit::Change {
                action: "credential.issued",
                subject_type: "credential",
                subject_id: credential.id.to_string(),
                organization_id: credential.organization_id,
                environment_id: credential.environment_id,
                current: Some(json!({
                    "kind": credential.kind,
                    "prefix": credential.prefix,
                    "scopes": credential.scopes,
                    "expiresAt": credential.expires_at,
                })),
                ..Default::default()
            },
        )
        .await?;

        Ok(Issued {
            credential,
            token: token.clone(),
        })
    })
    .await
}

/// The CLI tokens a member may see: their own, or every member's for owners. Newest first.
pub async fn user_tokens(member: &Member) -> laravel::Result<Vec<Credential>> {
    let everyone = member.can(Ability::ManageCredentials);
    Credential::query()
        .filter(Credential::kind.eq(CredentialKind::UserToken) & Credential::organization_id.eq(member.organization_id))
        .when(!everyone, |query| query.filter(Credential::user_id.eq(member.user_id)))
        .order_by(Credential::created_at.desc())
        .limit(200)
        .get()
        .await
}

/// The runtime credentials of an environment, newest first.
pub async fn runtime_credentials(environment: &Environment) -> laravel::Result<Vec<Credential>> {
    Credential::query()
        .filter(Credential::kind.eq(CredentialKind::Runtime) & Credential::environment_id.eq(environment.id))
        .order_by(Credential::created_at.desc())
        .limit(200)
        .get()
        .await
}
