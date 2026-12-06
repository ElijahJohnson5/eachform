//! Studio publishing for a delegated tenant admin (ADR-0020): offered revisions, previews,
//! publication requests and rollbacks, all scoped to the session's tenant and environment.

use laravel::prelude::*;
use laravel::str::Uuid;
use serde_json::{Value, json};

use crate::actions::publication_requests::{self, Ask};
use crate::actions::studio_features::{self, Rename};
use crate::actions::studio_rollbacks::{self, RollbackAsk};
use crate::actions::studio_switches::{self, Switch, SwitchAsk};
use crate::actions::{publication_status, studio_catalog};
use crate::http::api;
use crate::support::json;

fn no_store(status: StatusCode, body: Value) -> Response {
    (status, Json(body))
        .into_response()
        .with_header("cache-control", "no-store")
}

/// `GET /api/v1/studio/features`.
pub async fn index(request: Request) -> laravel::Result<Response> {
    let principal = api::studio(&request).await?;
    Ok(no_store(StatusCode::OK, studio_catalog::features(&principal).await?))
}

/// `GET /api/v1/studio/offers/{offer}/preview`.
pub async fn preview(Params(id): Params<Uuid>, request: Request) -> laravel::Result<Response> {
    let principal = api::studio(&request).await?;
    Ok(no_store(StatusCode::OK, studio_catalog::preview(&principal, id).await?))
}

/// `POST /api/v1/studio/offers/{offer}/publication`.
pub async fn store(Params(id): Params<Uuid>, request: Request) -> laravel::Result<Response> {
    let principal = api::studio(&request).await?;
    let ask: Ask = json::decode(api::body(&request), publication_requests::MAX_BODY_BYTES)?;
    let created = publication_requests::ask(&principal, &api::trace(&request), id, ask).await?;
    Ok(no_store(
        StatusCode::CREATED,
        json!(publication_status::view(&created).await?),
    ))
}

/// `GET /api/v1/studio/publications/{id}`.
pub async fn show(Params(id): Params<Uuid>, request: Request) -> laravel::Result<Response> {
    let principal = api::studio(&request).await?;
    Ok(no_store(StatusCode::OK, studio_catalog::request(&principal, id).await?))
}

/// `POST /api/v1/studio/features/{feature}/name`: rename one of the tenant's own features.
pub async fn rename(Params(feature): Params<String>, request: Request) -> laravel::Result<Response> {
    let principal = api::studio(&request).await?;
    let ask: Rename = json::decode(api::body(&request), studio_features::MAX_NAME_BYTES)?;
    let renamed = studio_features::rename(&principal, &api::trace(&request), &feature, ask).await?;
    Ok(no_store(StatusCode::OK, renamed))
}

/// `POST /api/v1/studio/features/{feature}/turn-off` (ADR-0042): turn one of the tenant's own
/// features off for its team.
pub async fn turn_off(Params(feature): Params<String>, request: Request) -> laravel::Result<Response> {
    switch(feature, request, Switch::Off).await
}

/// `POST /api/v1/studio/features/{feature}/turn-on` (ADR-0042): turn it on again.
pub async fn turn_on(Params(feature): Params<String>, request: Request) -> laravel::Result<Response> {
    switch(feature, request, Switch::On).await
}

async fn switch(feature: String, request: Request, to: Switch) -> laravel::Result<Response> {
    let principal = api::studio(&request).await?;
    let ask: SwitchAsk = json::decode(api::body(&request), studio_switches::MAX_BODY_BYTES)?;
    let done = studio_switches::switch(&principal, &api::trace(&request), &feature, ask, to).await?;
    Ok(no_store(StatusCode::OK, done))
}

/// `POST /api/v1/studio/features/{feature}/rollback`.
pub async fn rollback(Params(feature): Params<String>, request: Request) -> laravel::Result<Response> {
    let principal = api::studio(&request).await?;
    let ask: RollbackAsk = json::decode(api::body(&request), studio_rollbacks::MAX_BODY_BYTES)?;
    let done = studio_rollbacks::rollback(&principal, &api::trace(&request), &feature, ask).await?;
    Ok(no_store(
        StatusCode::CREATED,
        json!(publication_status::view(&done).await?),
    ))
}
