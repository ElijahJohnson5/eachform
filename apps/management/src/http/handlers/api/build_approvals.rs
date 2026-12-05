use eachform_protocol::ApproveRequest;
use laravel::prelude::*;
use laravel::str::Uuid;
use serde_json::Value;

use crate::actions::releases;
use crate::http::api;
use crate::support::json;

/// `POST /api/v1/builds/{id}/approve`: the signed artifact envelope.
pub async fn store(Params(id): Params<Uuid>, request: Request) -> laravel::Result<Json<Value>> {
    let (member, trace) = api::member(&request).await?;
    let approval: ApproveRequest = json::document(api::body(&request), 1024)?;

    Ok(Json(
        releases::approve(&member, &trace, id, &approval.artifact_digest, &approval.evidence).await?,
    ))
}
