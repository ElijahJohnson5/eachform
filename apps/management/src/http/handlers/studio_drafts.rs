use laravel::prelude::*;
use laravel::str::Uuid;

use crate::actions::studio_drafts;
use crate::http::api;
use crate::support::errors::RegistryError;
use crate::support::json;

pub async fn store(request: Request) -> laravel::Result<Response> {
    let principal = api::studio(&request).await?;
    let body = api::body(&request);
    if !body.is_empty()
        && !json::parse(body, 1024)?
            .as_object()
            .is_some_and(serde_json::Map::is_empty)
    {
        return Err(RegistryError::invalid(
            "The Studio fixture request must be an empty object.",
        ));
    }
    let (draft, created) = studio_drafts::save(&principal, &api::trace(&request)).await?;
    let status = if created { StatusCode::CREATED } else { StatusCode::OK };
    Ok((status, Json(draft))
        .into_response()
        .with_header("cache-control", "no-store"))
}

pub async fn show(Params(id): Params<Uuid>, request: Request) -> laravel::Result<Response> {
    let principal = api::studio(&request).await?;
    let draft = studio_drafts::show(&principal, id).await?;
    Ok(Json(draft).into_response().with_header("cache-control", "no-store"))
}
