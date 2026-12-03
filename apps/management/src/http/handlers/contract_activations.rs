use laravel::auth::Authenticated;
use laravel::inertia;
use laravel::prelude::*;

use crate::actions::access::Trace;
use crate::actions::contracts;
use crate::http::web;
use crate::models::User;

/// `POST …/environments/{environment}/contracts/{digest}/activation` (publishers and owners):
/// makes the snapshot the environment's active contract and queues a new generation.
pub async fn store(
    user: Authenticated<User>,
    Params((org, app, name, digest)): Params<(String, String, String, String)>,
) -> laravel::Result<Redirect> {
    let (member, _) = web::member(&user, &org).await?;
    web::on_field(
        contracts::activate(&member, &Trace::new(), &app, &name, &digest).await,
        "contract",
    )?;
    inertia::flash("toast", "Contract activated; a new generation is being published.")?;
    Ok(Redirect::to(format!(
        "/orgs/{org}/apps/{app}/environments/{name}/contracts"
    )))
}
