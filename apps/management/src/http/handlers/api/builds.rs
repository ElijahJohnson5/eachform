use laravel::http::Created;
use laravel::prelude::*;
use laravel::str::Uuid;
use serde::Deserialize;
use serde_json::{Value, json};

use crate::actions::builds::{self, BuildView};
use crate::http::api;
use crate::support::json;

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
struct NewBuild {
    environment: String,
}

/// `POST /api/v1/apps/{app}/features/{feature}/drafts/{revision}/builds`.
pub async fn store(
    Params((app, feature, revision)): Params<(String, String, i64)>,
    request: Request,
) -> laravel::Result<Created<Value>> {
    let (member, trace) = api::member(&request).await?;
    let body: NewBuild = json::decode(api::body(&request), 1024)?;
    let run = builds::queue(&member, &trace, &app, &feature, revision, &body.environment).await?;

    Ok(Created(json!({ "buildRunId": run.id, "state": run.status })))
}

/// `GET /api/v1/builds/{id}`.
pub async fn show(Params(id): Params<Uuid>, request: Request) -> laravel::Result<Json<BuildView>> {
    let (member, _) = api::member(&request).await?;

    Ok(Json(builds::view(&member, id).await?))
}
