use laravel::auth::Authenticated;
use laravel::inertia;
use laravel::prelude::*;
use laravel::str::Uuid;

use crate::actions::access::Trace;
use crate::actions::invitations;
use crate::http::web;
use crate::models::User;

/// `DELETE /orgs/{org}/invitations/{invitation}` (owners): revokes a pending invitation.
pub async fn destroy(
    user: Authenticated<User>,
    Params((org, invitation)): Params<(String, Uuid)>,
) -> laravel::Result<Redirect> {
    let (member, _) = web::member(&user, &org).await?;
    invitations::revoke(&member, &Trace::new(), invitation).await?;
    inertia::flash("toast", "Invitation revoked.")?;
    Ok(Redirect::to(format!("/orgs/{org}/members")))
}
