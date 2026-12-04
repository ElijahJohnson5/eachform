//! Bearer authentication for the machine API (`/api/v1`).
//!
//! Each machine handler resolves its caller explicitly to enforce the credential kind and scope.

use laravel::prelude::*;

use crate::actions::access::{Member, Trace};
use crate::actions::{credentials, runtime_sync, studio};
use crate::models::{Credential, CredentialKind, Environment, Scope};
use crate::support::errors::RegistryError;

/// A CLI token's user, acting in the token's organization with the token's scopes.
pub async fn member(request: &Request) -> laravel::Result<(Member, Trace)> {
    let credential = credential(request, CredentialKind::UserToken).await?;
    Ok((credentials::member_of(&credential).await?, trace(request)))
}

/// A runtime credential and the one environment it may sync.
pub async fn runtime(request: &Request) -> laravel::Result<(Credential, Environment)> {
    let credential = credential(request, CredentialKind::Runtime).await?;
    require_scope(&credential, Scope::RuntimeSync)?;
    let environment = runtime_sync::environment_of(&credential).await?;
    Ok((credential, environment))
}

/// The platform build-worker credential.
pub async fn build_worker(request: &Request) -> laravel::Result<Credential> {
    let credential = credential(request, CredentialKind::BuildWorker).await?;
    require_scope(&credential, Scope::BuildLease)?;
    Ok(credential)
}

/// A host's credential for exchanging delegated identity in one Studio environment.
pub async fn studio_broker(request: &Request) -> laravel::Result<Credential> {
    let credential = credential(request, CredentialKind::StudioBroker).await?;
    require_scope(&credential, Scope::StudioExchange)?;
    Ok(credential)
}

/// Consumes a Studio session after verifying the broker and tenant are still eligible.
pub async fn studio(request: &Request) -> laravel::Result<studio::Principal> {
    let token = request.bearer_token().ok_or(RegistryError::Unauthenticated)?;
    studio::consume(token).await
}

/// A live registry credential (`GET /api/v1/me`).
pub async fn any_credential(request: &Request) -> laravel::Result<Credential> {
    let token = request.bearer_token().ok_or(RegistryError::Unauthenticated)?;
    credentials::authenticate(token).await
}

/// The raw request body (the bytes digests are computed over).
pub fn body(request: &Request) -> &[u8] {
    request.content().map_or(&[], |bytes| bytes.as_ref())
}

pub fn trace(request: &Request) -> Trace {
    Trace::from_header(request.header("x-trace-id"))
}

async fn credential(request: &Request, kind: CredentialKind) -> laravel::Result<Credential> {
    let token = request.bearer_token().ok_or(RegistryError::Unauthenticated)?;
    let credential = credentials::authenticate(token).await?;
    if credential.kind != kind {
        return Err(RegistryError::Forbidden("This credential cannot use this endpoint.").into());
    }
    Ok(credential)
}

fn require_scope(credential: &Credential, scope: Scope) -> laravel::Result<()> {
    if credential.has_scope(scope) {
        Ok(())
    } else {
        Err(RegistryError::Forbidden("The credential lacks the required scope.").into())
    }
}
