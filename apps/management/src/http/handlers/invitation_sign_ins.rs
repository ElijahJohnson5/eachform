use laravel::auth::Authenticated;
use laravel::prelude::*;

use crate::models::User;

/// `GET /invitations/{token}/sign-in` (signed in): back to the invitation. A guest is sent to
/// the login page first and returns here afterwards, so they can accept with an existing account.
pub async fn show(_user: Authenticated<User>, Params(token): Params<String>) -> Redirect {
    Redirect::to(format!("/invitations/{token}"))
}
