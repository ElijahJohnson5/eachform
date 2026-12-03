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
pub struct NewTenant {
    #[validate(required, max_length(128))]
    external_id: String,
    #[validate(max_length(255))]
    name: Option<String>,
}

/// `POST /orgs/{org}/apps/{app}/environments/{environment}/tenants` (publishers and owners):
/// maps a host tenant explicitly. Nothing is installed for it until someone installs.
pub async fn store(
    user: Authenticated<User>,
    Params((org, app, name)): Params<(String, String, String)>,
    Valid(form): Valid<NewTenant>,
) -> laravel::Result<Redirect> {
    let (member, _) = web::member(&user, &org).await?;
    let tenant = web::on_field(
        environments::map_tenant(
            &member,
            &Trace::new(),
            &app,
            &name,
            &form.external_id,
            form.name.as_deref(),
        )
        .await,
        "external_id",
    )?;
    inertia::flash("toast", format!("Tenant {} mapped.", tenant.external_id))?;
    Ok(Redirect::back())
}
