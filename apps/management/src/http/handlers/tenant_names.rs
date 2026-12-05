use laravel::auth::Authenticated;
use laravel::inertia;
use laravel::prelude::*;

use crate::actions::access::Trace;
use crate::actions::console_tenants;
use crate::http::web;
use crate::models::User;

#[laravel::input]
#[validate(authenticated)]
#[derive(Debug)]
pub struct TenantNameForm {
    #[validate(required, max_length(255))]
    name: String,
}

/// `PUT …/environments/{environment}/tenants/{tenant}/name` (publishers and owners): the name the
/// Console shows for a tenant the host mapped by id alone.
pub async fn update(
    user: Authenticated<User>,
    Params((org, app, name, tenant)): Params<(String, String, String, String)>,
    Valid(form): Valid<TenantNameForm>,
) -> laravel::Result<Redirect> {
    let (member, _) = web::member(&user, &org).await?;
    let renamed = web::on_field(
        console_tenants::rename(&member, &Trace::new(), (&app, &name, &tenant), &form.name).await,
        "name",
    )?;
    inertia::flash(
        "toast",
        format!(
            "{} is now called {}.",
            renamed.external_id,
            renamed.name.as_deref().unwrap_or_default()
        ),
    )?;
    Ok(Redirect::back())
}
