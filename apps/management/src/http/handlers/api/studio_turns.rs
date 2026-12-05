//! Studio turns by their browser-made ids (E3-b), for a delegated tenant admin through the host
//! relay: register or renew a running turn's lease, and read where a turn is.

use laravel::prelude::*;
use laravel::str::Uuid;
use serde_json::Value;

use crate::actions::studio_turns::{self as turns, Lease};
use crate::http::api;
use crate::support::json;

fn no_store(body: Value) -> Response {
    (StatusCode::OK, Json(body))
        .into_response()
        .with_header("cache-control", "no-store")
}

/// `GET /api/v1/studio/conversations/{id}/turns/{turn}`.
pub async fn show(Params((id, turn)): Params<(Uuid, Uuid)>, request: Request) -> laravel::Result<Response> {
    let principal = api::studio(&request).await?;
    Ok(no_store(turns::show(&principal, id, turn).await?))
}

/// `POST /api/v1/studio/conversations/{id}/turns/{turn}/lease`: the turn, running until its lease
/// runs out.
pub async fn store(Params((id, turn)): Params<(Uuid, Uuid)>, request: Request) -> laravel::Result<Response> {
    let principal = api::studio(&request).await?;
    let lease: Lease = json::decode(api::body(&request), turns::MAX_LEASE_BYTES)?;
    Ok(no_store(turns::lease(&principal, id, turn, lease).await?))
}
