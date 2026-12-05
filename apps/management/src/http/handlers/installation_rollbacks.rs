use laravel::auth::Authenticated;
use laravel::inertia;
use laravel::prelude::*;

use crate::actions::access::Trace;
use crate::actions::installations;
use crate::http::handlers::installation_disables::{ReasonForm, on_moved, tenant_words};
use crate::http::web;
use crate::models::{Artifact, User};

/// `POST …/installations/{tenant}/{feature}/rollback` (publishers and owners): back to the
/// previous approved artifact, published as a new, higher generation, only while the artifact
/// the person saw is still installed.
pub async fn store(
    user: Authenticated<User>,
    Params((org, app, name, tenant, feature)): Params<(String, String, String, String, String)>,
    Valid(form): Valid<ReasonForm>,
) -> laravel::Result<Redirect> {
    let (member, _) = web::member(&user, &org).await?;
    let installation = on_moved(
        installations::rollback(
            &member,
            &Trace::new(),
            (&app, &name, &tenant, &feature),
            form.into_reason(),
        )
        .await,
    )?;
    let version = Artifact::find(installation.artifact_id)
        .await?
        .map(|artifact| artifact.version)
        .unwrap_or_default();
    inertia::flash(
        "toast",
        format!(
            "Rolled {} back to version {version}. It reaches them with the next generation.",
            tenant_words(&installation).await?
        ),
    )?;
    Ok(Redirect::to(format!(
        "/orgs/{org}/apps/{app}/environments/{name}/installations"
    )))
}
