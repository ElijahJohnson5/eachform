use laravel::auth::Auth;
use laravel::inertia::{self, Page};
use laravel::prelude::*;
use serde::Serialize;

use crate::actions::invitations;
use crate::models::{Role, User};

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ShowProps {
    pub token: String,
    pub organization: String,
    pub email: String,
    pub role: Role,
    pub expires_at: String,
    /// The signed-in user's email, if any.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub signed_in_as: Option<String>,
}

/// `GET /invitations/{token}`: what the invitation is for, and how to accept it. An unknown,
/// used, revoked or expired token is 404. The page does not say whether the invited email has
/// an account; both ways to accept are offered.
pub async fn show(auth: Auth<User>, Params(token): Params<String>) -> laravel::Result<Page> {
    let open = invitations::open(&token).await?;
    let signed_in_as = auth.user().await?.map(|user| user.email);
    Ok(inertia::render(
        "invitations/Show",
        ShowProps {
            token,
            organization: open.organization.name,
            email: open.invitation.email,
            role: open.invitation.role,
            expires_at: open.invitation.expires_at.to_string(),
            signed_in_as,
        },
    )
    .encrypt_history(true))
}
