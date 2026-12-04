//! `/api/v1/runtime/*` (contracts §6), for runtime credentials of one environment.

use eachform_protocol::signature::RuntimeSyncResponse;
use laravel::http::NoContent;
use laravel::prelude::*;
use serde_json::Value;

use crate::actions::runtime_sync;
use crate::http::api;
use crate::support::errors::RegistryError;

/// `GET /snapshots/latest`: the newest snapshot and index envelopes, with ETag/304.
pub async fn latest(request: Request) -> laravel::Result<Response> {
    let (_, environment) = api::runtime(&request).await?;
    let latest = runtime_sync::latest(&environment)
        .await?
        .ok_or(RegistryError::NotFound)?;
    let etag = format!("\"{}\"", latest.etag);

    if request
        .header("if-none-match")
        .is_some_and(|header| matches_etag(header, &latest.etag))
    {
        return Ok(StatusCode::NOT_MODIFIED.into_response().with_header("etag", etag));
    }

    let body = RuntimeSyncResponse {
        snapshot: latest.snapshot,
        index: latest.index,
    };
    Ok(Json(body)
        .into_response()
        .with_headers([("etag", etag.as_str()), ("cache-control", "no-cache")]))
}

/// `GET /artifacts/{digest}`: a signed artifact envelope the environment installs.
pub async fn artifact(Params(digest): Params<String>, request: Request) -> laravel::Result<Json<Value>> {
    let (_, environment) = api::runtime(&request).await?;

    Ok(Json(runtime_sync::artifact(&environment, &digest).await?))
}

/// `GET /blobs/{digest}`: bytes of a file of such an artifact, or of the active contract.
pub async fn blob(Params(digest): Params<String>, request: Request) -> laravel::Result<Response> {
    let (_, environment) = api::runtime(&request).await?;
    let bytes = runtime_sync::blob(&environment, &digest).await?;

    Ok(bytes.into_response().with_headers([
        ("content-type", "application/octet-stream"),
        ("cache-control", "private, max-age=31536000, immutable"),
    ]))
}

/// `POST /ack`.
pub async fn ack(request: Request) -> laravel::Result<NoContent> {
    let (credential, environment) = api::runtime(&request).await?;
    runtime_sync::ack(&environment, &credential, api::body(&request)).await?;

    Ok(NoContent)
}

fn matches_etag(header: &str, digest: &str) -> bool {
    header.split(',').any(|candidate| {
        let candidate = candidate.trim();
        candidate == "*" || candidate.trim_start_matches("W/").trim_matches('"') == digest
    })
}
