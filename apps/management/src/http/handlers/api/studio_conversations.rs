//! Studio authoring conversations (ADR-0023) for a delegated tenant admin, through the host relay:
//! list the drafts waiting to be published, start one on an installed feature, read it, and save a
//! turn the host's engine produced.

use laravel::prelude::*;
use laravel::str::Uuid;
use serde_json::Value;

use crate::actions::studio_conversations::{self as conversations, Start, Turn};
use crate::actions::studio_saved_drafts;
use crate::http::api;
use crate::support::json;

fn no_store(status: StatusCode, body: Value) -> Response {
    (status, Json(body))
        .into_response()
        .with_header("cache-control", "no-store")
}

/// `GET /api/v1/studio/conversations`: the tenant's saved drafts waiting to be published.
pub async fn index(request: Request) -> laravel::Result<Response> {
    let principal = api::studio(&request).await?;
    Ok(no_store(StatusCode::OK, studio_saved_drafts::index(&principal).await?))
}

/// `POST /api/v1/studio/conversations`.
pub async fn store(request: Request) -> laravel::Result<Response> {
    let principal = api::studio(&request).await?;
    let start: Start = json::decode(api::body(&request), conversations::MAX_START_BYTES)?;
    Ok(no_store(
        StatusCode::CREATED,
        conversations::start(&principal, start).await?,
    ))
}

/// `GET /api/v1/studio/conversations/{id}`.
pub async fn show(Params(id): Params<Uuid>, request: Request) -> laravel::Result<Response> {
    let principal = api::studio(&request).await?;
    Ok(no_store(StatusCode::OK, conversations::show(&principal, id).await?))
}

/// `POST /api/v1/studio/conversations/{id}/turns`.
pub async fn update(Params(id): Params<Uuid>, request: Request) -> laravel::Result<Response> {
    let principal = api::studio(&request).await?;
    let turn: Turn = json::decode(api::body(&request), conversations::MAX_TURN_BYTES)?;
    Ok(no_store(
        StatusCode::CREATED,
        conversations::record(&principal, id, turn).await?,
    ))
}
