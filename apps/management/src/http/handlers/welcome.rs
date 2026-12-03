use laravel::auth::Auth;
use laravel::prelude::*;

use crate::models::User;

/// The site root has nothing of its own to show: guests go to sign in, signed-in users to their
/// dashboard (which lists their organizations).
pub async fn show(auth: Auth<User>) -> laravel::Result<Redirect> {
    let target = if auth.user().await?.is_some() {
        "/dashboard"
    } else {
        "/login"
    };
    Ok(Redirect::to(target.to_owned()))
}
