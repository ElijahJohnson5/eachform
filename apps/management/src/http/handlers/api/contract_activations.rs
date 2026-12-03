use laravel::http::NoContent;
use laravel::prelude::*;

use crate::actions::contracts;
use crate::http::api;

/// `POST /api/v1/apps/{app}/environments/{env}/contracts/{digest}/activate`.
pub async fn store(
    Params((app, environment, digest)): Params<(String, String, String)>,
    request: Request,
) -> laravel::Result<NoContent> {
    let (member, trace) = api::member(&request).await?;
    contracts::activate(&member, &trace, &app, &environment, &digest).await?;

    Ok(NoContent)
}
