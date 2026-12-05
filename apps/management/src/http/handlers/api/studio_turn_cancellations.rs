//! Stopping a running Studio turn (E3-b): it can no longer be saved.

use laravel::prelude::*;
use laravel::str::Uuid;

use crate::actions::studio_turns;
use crate::http::api;

/// `POST /api/v1/studio/conversations/{id}/turns/{turn}/cancellation`.
pub async fn store(Params((id, turn)): Params<(Uuid, Uuid)>, request: Request) -> laravel::Result<Response> {
    let principal = api::studio(&request).await?;
    Ok(
        (StatusCode::OK, Json(studio_turns::cancel(&principal, id, turn).await?))
            .into_response()
            .with_header("cache-control", "no-store"),
    )
}
