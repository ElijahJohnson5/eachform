//! Capability catalog registration (ADR-0027), with a CLI token (`eachform contracts push
//! --catalog`): the catalog change facts read the page surfaces' roles from.

use laravel::prelude::*;
use serde_json::json;

use crate::actions::catalogs;
use crate::http::api;
use crate::http::handlers::api::installations::EnvironmentPath;

/// `POST /api/v1/apps/{app}/environments/{env}/catalogs`: 201 when new, 200 when known.
pub async fn store(Params(path): Params<EnvironmentPath>, request: Request) -> laravel::Result<Response> {
    let (member, trace) = api::member(&request).await?;
    let (snapshot, created) =
        catalogs::register(&member, &trace, &path.app, &path.environment, api::body(&request)).await?;
    let status = if created { StatusCode::CREATED } else { StatusCode::OK };
    let body = json!({
        "id": snapshot.id,
        "digest": snapshot.digest,
        "contract": snapshot.contract_digest,
    });
    Ok((status, Json(body)).into_response())
}
