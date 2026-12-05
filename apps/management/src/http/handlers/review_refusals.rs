use laravel::auth::Authenticated;
use laravel::inertia;
use laravel::prelude::*;
use laravel::str::Uuid;

use crate::actions::access::Trace;
use crate::actions::publication_requests::{self, Refusing};
use crate::http::handlers::review_approvals::problem;
use crate::http::web;
use crate::models::User;

#[laravel::input]
#[validate(authenticated)]
#[derive(Debug)]
pub struct RefusalForm {
    /// Shown to the tenant in Studio.
    #[validate(required, max_length(1000))]
    reason: String,
}

/// `POST …/environments/{environment}/reviews/{id}/refusal` (publishers and owners): refuses a
/// waiting request with a reason the tenant sees. A request that is no longer waiting comes back
/// as the `decision` flash.
pub async fn store(
    user: Authenticated<User>,
    Params((org, app, name, id)): Params<(String, String, String, Uuid)>,
    Valid(form): Valid<RefusalForm>,
) -> laravel::Result<Redirect> {
    let (member, _) = web::member(&user, &org).await?;
    let refused = publication_requests::refuse(
        &member,
        &Trace::new(),
        &app,
        &name,
        id,
        Refusing { reason: form.reason },
    )
    .await;
    match refused {
        Ok(_) => inertia::flash("toast", "Refused. The tenant sees your reason in Studio.")?,
        Err(error) => inertia::flash("decision", problem(error)?)?,
    }
    Ok(Redirect::to(format!(
        "/orgs/{org}/apps/{app}/environments/{name}/reviews/{id}"
    )))
}
