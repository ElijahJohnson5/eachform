use laravel::auth::Authenticated;
use laravel::inertia;
use laravel::prelude::*;

use crate::actions::access::Trace;
use crate::actions::installations::{self, Reason};
use crate::http::web;
use crate::models::User;

#[laravel::input]
#[validate(authenticated)]
#[derive(Debug)]
pub struct ReasonForm {
    #[validate(required, max_length(1000))]
    pub reason: String,
}

/// `POST …/installations/{tenant}/{feature}/disable` (publishers and owners).
pub async fn store(
    user: Authenticated<User>,
    Params((org, app, name, tenant, feature)): Params<(String, String, String, String, String)>,
    Valid(form): Valid<ReasonForm>,
) -> laravel::Result<Redirect> {
    let (member, _) = web::member(&user, &org).await?;
    web::on_field(
        installations::disable(
            &member,
            &Trace::new(),
            (&app, &name, &tenant, &feature),
            Reason { reason: form.reason },
        )
        .await,
        "reason",
    )?;
    inertia::flash("toast", format!("Disabled {feature} for {tenant}."))?;
    Ok(Redirect::to(format!(
        "/orgs/{org}/apps/{app}/environments/{name}/installations"
    )))
}
