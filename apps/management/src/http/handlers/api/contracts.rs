use laravel::prelude::*;
use serde_json::json;

use crate::actions::contracts;
use crate::http::api;

/// `POST /api/v1/apps/{app}/environments/{env}/contracts`: 201 when new, 200 when known.
pub async fn store(
    Params((app, environment)): Params<(String, String)>,
    request: Request,
) -> laravel::Result<Response> {
    let (member, trace) = api::member(&request).await?;
    let (snapshot, created) = contracts::register(&member, &trace, &app, &environment, api::body(&request)).await?;

    let status = if created { StatusCode::CREATED } else { StatusCode::OK };
    Ok((status, Json(json!({ "id": snapshot.id, "digest": snapshot.digest }))).into_response())
}
