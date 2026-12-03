use laravel::auth::Authenticated;
use laravel::inertia;
use laravel::prelude::*;
use laravel::str::Uuid;

use crate::actions::access::Trace;
use crate::actions::credentials;
use crate::http::web;
use crate::models::User;

/// `DELETE /orgs/{org}/credentials/{id}`: revokes a credential of the organization (your own
/// tokens, or any credential for owners).
pub async fn destroy(
    user: Authenticated<User>,
    Params((org, id)): Params<(String, Uuid)>,
) -> laravel::Result<Redirect> {
    let (member, _) = web::member(&user, &org).await?;
    let credential = credentials::revoke(&member, &Trace::new(), id).await?;
    inertia::flash("toast", format!("Revoked {}…", credential.prefix))?;
    Ok(Redirect::back())
}
