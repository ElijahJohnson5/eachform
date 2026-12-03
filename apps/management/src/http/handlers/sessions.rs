use laravel::auth::Auth;
use laravel::hash::Password;
use laravel::inertia::{self, Inertia, Page};
use laravel::prelude::*;

use crate::http::handlers::dashboard;
use crate::models::User;

#[laravel::input]
#[validate(anyone)]
#[derive(Debug)]
pub struct Login {
    #[transform(lowercase)]
    #[validate(required, email)]
    email: String,
    #[validate(required)]
    password: Password,
    #[serde(default)]
    remember: bool,
}

#[laravel::auth::page(login)]
pub async fn create() -> Page {
    inertia::render("auth/Login", ())
}

pub async fn store(auth: Auth<User>, form: Valid<Login>) -> laravel::Result<Redirect> {
    auth.attempt(&form.email, &form.password)
        .remember(form.remember)
        .await?;

    Ok(Redirect::intended(dashboard::show, ()))
}

pub async fn destroy(auth: Auth<User>, inertia: Inertia) -> laravel::Result<Redirect> {
    auth.logout().await?;

    inertia.clear_history();

    Ok(Redirect::to("/login"))
}
