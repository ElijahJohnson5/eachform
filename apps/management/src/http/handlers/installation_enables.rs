use laravel::auth::Authenticated;
use laravel::inertia;
use laravel::prelude::*;

use crate::actions::access::Trace;
use crate::actions::installation_switches;
use crate::http::handlers::installation_disables::{ReasonForm, on_moved, tenant_words};
use crate::http::web;
use crate::models::User;

/// `POST …/installations/{tenant}/{feature}/enable` (publishers and owners, ADR-0042): turns an
/// installation the provider turned off on again at the revision it had, only while the artifact
/// the person saw is still installed.
pub async fn store(
    user: Authenticated<User>,
    Params((org, app, name, tenant, feature)): Params<(String, String, String, String, String)>,
    Valid(form): Valid<ReasonForm>,
) -> laravel::Result<Redirect> {
    let (member, _) = web::member(&user, &org).await?;
    let installation = on_moved(
        installation_switches::enable(
            &member,
            &Trace::new(),
            (&app, &name, &tenant, &feature),
            form.into_reason(),
        )
        .await,
    )?;
    inertia::flash(
        "toast",
        format!(
            "Turned back on for {}. It reaches them with the next generation.",
            tenant_words(&installation).await?
        ),
    )?;
    Ok(Redirect::to(format!(
        "/orgs/{org}/apps/{app}/environments/{name}/installations"
    )))
}
