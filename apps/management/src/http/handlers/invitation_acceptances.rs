use laravel::auth::Auth;
use laravel::hash::Password;
use laravel::prelude::*;

use crate::actions::access::Trace;
use crate::actions::invitations;
use crate::http::web;
use crate::models::{Organization, User};
use crate::support::errors::OrNotFound;

/// A new account's details, for a guest accepting an invitation.
#[laravel::input]
#[validate(anyone)]
#[derive(Debug)]
pub struct NewAccount {
    #[validate(required, max_length(255))]
    name: String,
    #[validate(required, password(min = 12), confirmed)]
    password: Password,
}

/// `POST /invitations/{token}/acceptance` (signed in): joins as the signed-in user, whose email
/// must be the invited one.
pub async fn store(auth: Auth<User>, Params(token): Params<String>) -> laravel::Result<Redirect> {
    let user = auth
        .user()
        .await?
        .ok_or_else(|| laravel::Error::msg("unauthenticated"))?;
    let membership = web::on_field(invitations::accept(&user, &token, &Trace::new()).await, "invitation")?;
    joined(membership.organization_id).await
}

/// `POST /invitations/{token}/account` (guests): creates the invited email's account with the
/// invitee's own password, signs them in and joins. Refused when the account exists.
pub async fn create(
    auth: Auth<User>,
    Params(token): Params<String>,
    Valid(form): Valid<NewAccount>,
) -> laravel::Result<Redirect> {
    let (user, membership) = web::on_field(
        invitations::accept_with_new_account(&token, &form.name, form.password.as_str(), &Trace::new()).await,
        "email",
    )?;
    auth.login(&user).await?;
    joined(membership.organization_id).await
}

async fn joined(organization_id: laravel::str::Uuid) -> laravel::Result<Redirect> {
    let organization = Organization::find(organization_id).await?.or_not_found()?;
    Ok(Redirect::to(format!("/orgs/{}", organization.slug)))
}
