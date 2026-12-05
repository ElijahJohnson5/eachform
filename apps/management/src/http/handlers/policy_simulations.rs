use laravel::auth::Authenticated;
use laravel::inertia;
use laravel::prelude::*;

use crate::actions::{console_policy, decision_log};
use crate::http::web;
use crate::models::User;

/// `POST …/environments/{environment}/policy/simulation` (any member): replays the draft policy in
/// the body over the change facts of the environment's latest automatic decisions and flashes
/// the result (`simulation`) back to the policy page. Nothing is stored. A draft the protocol
/// refuses comes back as the `policy` form error.
pub async fn store(
    user: Authenticated<User>,
    Params((org, app, name)): Params<(String, String, String)>,
    request: Request,
) -> laravel::Result<Redirect> {
    let (member, _) = web::member(&user, &org).await?;
    let (_, environment) = member.environment(&app, &name).await?;
    let body = request.content().map_or(&[][..], |bytes| bytes.as_ref());
    let simulation = web::on_field(decision_log::simulate(&member, &app, &name, body).await, "policy")?;
    inertia::flash(
        "simulation",
        console_policy::simulation_view(&environment, simulation).await?,
    )?;
    Ok(Redirect::to(format!(
        "/orgs/{org}/apps/{app}/environments/{name}/policy"
    )))
}
