use eachform_protocol::{BuildCreated, BuildRequest};
use laravel::http::Created;
use laravel::pagination::CursorPaginator;
use laravel::prelude::*;
use laravel::str::Uuid;

use crate::actions::build_listing::{self, BuildFilter, BuildSummary};
use crate::actions::builds::{self, BuildView};
use crate::http::api;
use crate::http::handlers::api::installations::EnvironmentPath;
use crate::support::json;

/// `?feature=&status=&limit=` (and the paginator's `cursor`) of the environment's build list.
#[laravel::query]
#[derive(Debug)]
pub struct BuildQuery {
    feature: Option<String>,
    status: Option<String>,
    limit: Option<u32>,
}

/// `GET /api/v1/apps/{app}/environments/{environment}/builds` (any member): the environment's
/// provider builds, newest first, filterable by feature and state, one cursor page at a time.
pub async fn index(
    Params(path): Params<EnvironmentPath>,
    Query(query): Query<BuildQuery>,
    request: Request,
) -> laravel::Result<Json<CursorPaginator<BuildSummary>>> {
    let (member, _) = api::member(&request).await?;
    let filter = BuildFilter {
        feature: query.feature,
        status: query.status,
        limit: query.limit,
    };
    Ok(Json(
        build_listing::list(&member, &path.app, &path.environment, filter).await?,
    ))
}

/// `POST /api/v1/apps/{app}/features/{feature}/drafts/{revision}/builds`.
pub async fn store(
    Params((app, feature, revision)): Params<(String, String, i64)>,
    request: Request,
) -> laravel::Result<Created<BuildCreated>> {
    let (member, trace) = api::member(&request).await?;
    let body: BuildRequest = json::document(api::body(&request), 1024)?;
    let run = builds::queue(&member, &trace, &app, &feature, revision, &body.environment).await?;

    Ok(Created(BuildCreated {
        build_run_id: run.id.to_string(),
        state: json::from_value(serde_json::to_value(run.status)?)?,
    }))
}

/// `GET /api/v1/builds/{id}`.
pub async fn show(Params(id): Params<Uuid>, request: Request) -> laravel::Result<Json<BuildView>> {
    let (member, _) = api::member(&request).await?;

    Ok(Json(builds::view(&member, id).await?))
}
