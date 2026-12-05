use laravel::auth::Authenticated;
use laravel::inertia;
use laravel::prelude::*;
use laravel::str::Uuid;

use crate::actions::access::Trace;
use crate::actions::{builds, releases};
use crate::http::web;
use crate::models::User;
use crate::support::errors::RegistryError;

#[laravel::input]
#[validate(authenticated)]
#[derive(Debug)]
pub struct Approval {
    /// The digest the publisher was shown; approval binds to exactly this artifact.
    #[validate(required, max_length(71))]
    artifact_digest: String,
}

/// `POST /orgs/{org}/apps/{app}/builds/{build}/approval` (publishers and owners): signs the
/// build's artifact if the submitted digest is the one it produced.
pub async fn store(
    user: Authenticated<User>,
    Params((org, app, id)): Params<(String, String, Uuid)>,
    Valid(form): Valid<Approval>,
) -> laravel::Result<Redirect> {
    let (member, _) = web::member(&user, &org).await?;
    let application = member.application(&app).await?;
    if builds::find(&member, id).await?.application_id != application.id {
        return Err(RegistryError::not_found());
    }
    web::on_field(
        releases::approve(&member, &Trace::new(), id, &form.artifact_digest, &[]).await,
        "artifact_digest",
    )?;
    inertia::flash("toast", "Artifact approved and signed.")?;
    Ok(Redirect::back())
}
