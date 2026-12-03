use laravel::auth::Auth;
use laravel::hash::Password;
use laravel::inertia::{self, Inertia, Page};
use laravel::prelude::*;
use laravel::rate_limit::{self, Limit};
use laravel::validation::ValidRequest;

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

/// Failed sign-ins allowed per email address and client address (a person mistyping).
const PER_PAIR: Limit = Limit::per_minute(5);
/// Failed sign-ins allowed per email address from anywhere (guessing one account's password
/// from many addresses).
const PER_EMAIL: Limit = Limit::per_hour(30);
/// Failed sign-ins allowed per client address for any email (password spraying).
const PER_ADDRESS: Limit = Limit::per_hour(100);

/// `POST /login`. Only failed attempts count (security review P3X-3), against three limits:
/// the email and client address together, the email alone and the client address alone. A
/// limit is checked before the password, so a throttled request does no password work and the
/// answer (`429`) does not depend on whether the account exists or the password is right. The
/// failure itself is the framework's uniform "credentials do not match" for unknown emails and
/// wrong passwords alike. A successful sign-in clears the email's counters, not the address's.
pub async fn store(auth: Auth<User>, form: ValidRequest<Login>) -> laravel::Result<Redirect> {
    let email = form.email.as_str();
    let address = form.request().ip();
    let keys = [
        (format!("login:pair:{email}|{address}"), PER_PAIR),
        (format!("login:email:{email}"), PER_EMAIL),
        (format!("login:address:{address}"), PER_ADDRESS),
    ];
    for (key, limit) in &keys {
        rate_limit::check(key, *limit).await??;
    }

    if let Err(error) = auth.attempt(&form.email, &form.password).remember(form.remember).await {
        for (key, limit) in &keys {
            rate_limit::hit(key, *limit).await?;
        }
        return Err(error);
    }

    for (key, _) in &keys[..2] {
        rate_limit::clear(key).await?;
    }
    Ok(Redirect::intended(dashboard::show, ()))
}

pub async fn destroy(auth: Auth<User>, inertia: Inertia) -> laravel::Result<Redirect> {
    auth.logout().await?;

    inertia.clear_history();

    Ok(Redirect::to("/login"))
}
