use laravel::auth::Authenticated;
use laravel::prelude::*;

use crate::actions::access::Trace;
use crate::actions::studio;
use crate::http::web;
use crate::models::User;

#[laravel::input]
#[validate(authenticated)]
#[derive(Debug)]
pub struct StudioEligibility {
    #[validate(required, max_length(128))]
    external_id: String,
    enabled: bool,
}

/// Sets Eachform Studio eligibility for an explicitly mapped tenant (owners).
pub async fn update(
    user: Authenticated<User>,
    Params((org, app, environment)): Params<(String, String, String)>,
    Valid(form): Valid<StudioEligibility>,
) -> laravel::Result<Redirect> {
    let (member, _) = web::member(&user, &org).await?;
    studio::set_eligibility(
        &member,
        &Trace::new(),
        &app,
        &environment,
        &form.external_id,
        form.enabled,
    )
    .await?;
    Ok(Redirect::back())
}
