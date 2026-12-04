use laravel::prelude::*;
use serde_json::{Value, json};

use crate::actions::access::Member;
use crate::actions::runtime_sync;
use crate::http::api;
use crate::models::{CredentialKind, Organization, User};
use crate::support::errors::{OrNotFound, RegistryError};

/// `GET /api/v1/me`: registry identity and credential metadata (id, name,
/// prefix, scopes, expiry; never the token or its hash) and, for a CLI token, its user,
/// organization and current role; for a runtime credential, its environment.
pub async fn show(request: Request) -> laravel::Result<Json<Value>> {
    let credential = api::any_credential(&request).await?;
    let mut body = json!({
        "kind": credential.kind,
        "credential": {
            "id": credential.id,
            "name": credential.name,
            "prefix": credential.prefix,
            "scopes": credential.scopes,
            "expiresAt": credential.expires_at,
        },
    });
    match credential.kind {
        CredentialKind::UserToken => {
            let member: Member = crate::actions::credentials::member_of(&credential).await?;
            let user = User::find(member.user_id).await?.or_not_found()?;
            let organization = Organization::find(member.organization_id).await?.or_not_found()?;
            body["user"] = json!({ "id": user.id, "name": user.name, "email": user.email });
            body["organization"] =
                json!({ "id": organization.id, "slug": organization.slug, "name": organization.name });
            body["role"] = json!(member.role);
        }
        CredentialKind::Runtime => {
            let environment = runtime_sync::environment_of(&credential).await?;
            let application = crate::actions::contracts::application_of(&environment).await?;
            body["environment"] = json!({ "id": environment.id, "name": environment.name, "app": application.slug });
        }
        CredentialKind::BuildWorker => {}
        CredentialKind::StudioBroker => {
            return Err(RegistryError::Forbidden("This credential cannot use this endpoint.").into());
        }
    }
    Ok(Json(body))
}
