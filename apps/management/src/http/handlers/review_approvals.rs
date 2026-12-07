use laravel::auth::Authenticated;
use laravel::inertia;
use laravel::prelude::*;
use laravel::str::Uuid;
use serde_json::{Value, json};

use crate::actions::access::Trace;
use crate::actions::publication_requests::{self, Approval};
use crate::eachform::guards::GuardRefused;
use crate::http::web;
use crate::models::User;
use crate::support::errors::{Refusal, RegistryError};

#[laravel::input]
#[validate(authenticated)]
#[derive(Debug)]
pub struct ApprovalForm {
    /// The digests the page displayed: the approval binds to exactly what the publisher saw.
    #[validate(required, max_length(71))]
    artifact_digest: String,
    #[validate(required, max_length(71))]
    binding_digest: String,
    /// The provider evidence the page showed (ADR-0026), by digest.
    #[serde(default)]
    #[validate(max_items(16))]
    evidence: Vec<String>,
}

/// `POST …/environments/{environment}/reviews/{id}/approval` (publishers and owners): approves
/// the request exactly as displayed, through the same action as the CLI. A refusal (a stale
/// request, digests that no longer match, missing evidence) comes back to the request page as the
/// `decision` flash, which says what changed; the page reloads with the current state.
pub async fn store(
    user: Authenticated<User>,
    Params((org, app, name, id)): Params<(String, String, String, Uuid)>,
    Valid(form): Valid<ApprovalForm>,
) -> laravel::Result<Redirect> {
    let (member, _) = web::member(&user, &org).await?;
    let approval = Approval {
        artifact_digest: form.artifact_digest,
        binding_digest: form.binding_digest,
        evidence: form.evidence,
    };
    let approved = Box::pin(publication_requests::approve(
        &member,
        &Trace::new(),
        &app,
        &name,
        id,
        approval,
    ))
    .await;
    match approved {
        Ok(request) => inertia::flash(
            "toast",
            format!(
                "Approved. The tenant gets {} once your runtimes pick it up.",
                request.binding["version"].as_str().unwrap_or("it")
            ),
        )?,
        Err(error) => inertia::flash("decision", problem(error)?)?,
    }
    Ok(Redirect::to(format!(
        "/orgs/{org}/apps/{app}/environments/{name}/reviews/{id}"
    )))
}

/// A refusal of the decision as the request page shows it; authorization, missing records and
/// server errors pass through.
pub fn problem(error: laravel::Error) -> laravel::Result<Value> {
    if let Some(refusal) = error.downcast_ref::<Refusal>() {
        return Ok(json!({ "code": refusal.code, "message": refusal.message, "details": refusal.details }));
    }
    // A guard's denial (its reasons, in plain words) or no decision: the same words the API says.
    if let Some(refused) = error.downcast_ref::<GuardRefused>() {
        let problem = refused.problem();
        return Ok(json!({ "code": problem.code, "message": problem.message, "details": problem.details }));
    }
    match error.downcast_ref::<RegistryError>() {
        Some(RegistryError::Conflict(message) | RegistryError::Invalid(message)) => {
            Ok(json!({ "code": "refused", "message": message, "details": Value::Null }))
        }
        Some(RegistryError::Unavailable(message)) => {
            Ok(json!({ "code": "unavailable", "message": message, "details": Value::Null }))
        }
        _ => Err(error),
    }
}
