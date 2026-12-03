use laravel::auth::Authenticated;
use laravel::inertia;
use laravel::prelude::*;

use crate::actions::access::Trace;
use crate::actions::installations::{self, Reason};
use crate::http::handlers::installation_disables::ReasonForm;
use crate::http::web;
use crate::models::User;

/// `POST …/installations/{tenant}/{feature}/rollback` (publishers and owners): back to the
/// previous approved artifact, published as a new, higher generation.
pub async fn store(
    user: Authenticated<User>,
    Params((org, app, name, tenant, feature)): Params<(String, String, String, String, String)>,
    Valid(form): Valid<ReasonForm>,
) -> laravel::Result<Redirect> {
    let (member, _) = web::member(&user, &org).await?;
    web::on_field(
        installations::rollback(
            &member,
            &Trace::new(),
            (&app, &name, &tenant, &feature),
            Reason { reason: form.reason },
        )
        .await,
        "reason",
    )?;
    inertia::flash("toast", format!("Rolled back {feature} for {tenant}."))?;
    Ok(Redirect::to(format!(
        "/orgs/{org}/apps/{app}/environments/{name}/installations"
    )))
}
