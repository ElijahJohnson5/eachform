use laravel::auth::Authenticated;
use laravel::inertia;
use laravel::prelude::*;

use crate::actions::access::Trace;
use crate::actions::environments;
use crate::http::web;
use crate::models::User;

#[laravel::input]
#[validate(authenticated)]
#[derive(Debug)]
pub struct LeaseChange {
    #[validate(min_value(1))]
    lease_seconds: i64,
}

/// `PUT /orgs/{org}/apps/{app}/environments/{environment}/lease` (owners). Applies from the
/// next generation.
pub async fn update(
    user: Authenticated<User>,
    Params((org, app, name)): Params<(String, String, String)>,
    Valid(form): Valid<LeaseChange>,
) -> laravel::Result<Redirect> {
    let (member, _) = web::member(&user, &org).await?;
    web::on_field(
        environments::set_lease(&member, &Trace::new(), &app, &name, form.lease_seconds).await,
        "lease_seconds",
    )?;
    inertia::flash("toast", "Lease updated; it applies from the next generation.")?;
    Ok(Redirect::to(format!("/orgs/{org}/apps/{app}/environments/{name}")))
}
