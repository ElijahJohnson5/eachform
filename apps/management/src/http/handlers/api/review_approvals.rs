//! Approving a reviewed request by id (ADR-0027).

use laravel::prelude::*;
use serde_json::Value;

use crate::actions::publication_approvals::{self, ReviewApproval};
use crate::actions::publication_requests;
use crate::http::api;
use crate::http::handlers::api::publication_requests::RequestPath;
use crate::support::json;

/// `POST …/environments/{env}/reviews/{id}/approve`: an empty body approves what the request
/// stores; `artifactDigest`/`bindingDigest` pin it, `evidence` lists the guard evidence digests.
pub async fn store(Params(path): Params<RequestPath>, request: Request) -> laravel::Result<Json<Value>> {
    let (member, trace) = api::member(&request).await?;
    let body = api::body(&request);
    let pin: ReviewApproval = if body.is_empty() {
        ReviewApproval::default()
    } else {
        json::decode(body, publication_requests::MAX_BODY_BYTES)?
    };
    let approved = Box::pin(publication_approvals::approve_by_id(
        &member,
        &trace,
        &path.app,
        &path.environment,
        path.id,
        pin,
    ))
    .await?;
    Ok(Json(publication_requests::view(&approved).await?))
}
