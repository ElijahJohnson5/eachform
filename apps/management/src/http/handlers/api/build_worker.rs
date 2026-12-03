//! `/api/v1/build-worker/*` (contracts §9), for the platform build-worker credential only.

use laravel::http::NoContent;
use laravel::prelude::*;
use laravel::str::Uuid;
use serde::Deserialize;
use serde_json::json;

use crate::actions::build_worker;
use crate::http::api;
use crate::support::errors::RegistryError;
use crate::support::json;

/// The lease token travels in this header on blob uploads, whose body is the blob itself.
pub const LEASE_TOKEN_HEADER: &str = "x-adaptive-lease-token";

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct LeaseRequest {
    worker_id: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Heartbeat {
    lease_token: String,
}

/// `POST /lease`: the next queued build, or 204 when there is none.
pub async fn lease(request: Request) -> laravel::Result<Response> {
    let credential = api::build_worker(&request).await?;
    let body: LeaseRequest = json::decode(api::body(&request), 1024)?;

    Ok(match build_worker::lease(credential.id, &body.worker_id).await? {
        Some(lease) => Json(lease).into_response(),
        None => NoContent.into_response(),
    })
}

/// `POST /builds/{id}/heartbeat`: extends the lease, or 409 if it was lost.
pub async fn heartbeat(Params(id): Params<Uuid>, request: Request) -> laravel::Result<Response> {
    api::build_worker(&request).await?;
    let body: Heartbeat = json::decode(api::body(&request), 1024)?;
    let expires = build_worker::heartbeat(id, &body.lease_token).await?;

    Ok(Json(json!({ "leaseExpiresAt": expires })).into_response())
}

/// `PUT /builds/{id}/blobs/{digest}`: the raw bytes, checked against the digest.
pub async fn upload(Params((id, digest)): Params<(Uuid, String)>, request: Request) -> laravel::Result<NoContent> {
    api::build_worker(&request).await?;
    let token = request
        .header(LEASE_TOKEN_HEADER)
        .ok_or(RegistryError::Conflict("The lease was lost.".to_owned()))?;
    build_worker::upload(id, token, &digest, api::body(&request)).await?;

    Ok(NoContent)
}

/// `POST /builds/{id}/complete`.
pub async fn complete(Params(id): Params<Uuid>, request: Request) -> laravel::Result<NoContent> {
    api::build_worker(&request).await?;
    build_worker::complete(id, api::body(&request)).await?;

    Ok(NoContent)
}
