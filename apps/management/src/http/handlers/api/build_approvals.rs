use laravel::prelude::*;
use laravel::str::Uuid;
use serde::Deserialize;
use serde_json::Value;

use crate::actions::releases;
use crate::http::api;
use crate::support::json;

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Approval {
    artifact_digest: String,
}

/// `POST /api/v1/builds/{id}/approve`: the signed artifact envelope.
pub async fn store(Params(id): Params<Uuid>, request: Request) -> laravel::Result<Json<Value>> {
    let (member, trace) = api::member(&request).await?;
    let approval: Approval = json::decode(api::body(&request), 1024)?;

    Ok(Json(
        releases::approve(&member, &trace, id, &approval.artifact_digest).await?,
    ))
}
