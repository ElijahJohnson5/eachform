//! Studio draft builds (ADR-0024) for a delegated tenant admin, through the host relay: build the
//! conversation's latest saved draft for review, in the tenant's own scope.

use laravel::prelude::*;
use laravel::str::Uuid;

use crate::actions::studio_candidates::{self as candidates, CandidateAsk};
use crate::actions::studio_conversations;
use crate::http::api;
use crate::support::json;

/// `POST /api/v1/studio/conversations/{id}/candidates`: the conversation, with its builds. A new
/// build is 201, the same draft's existing build 200.
pub async fn store(Params(id): Params<Uuid>, request: Request) -> laravel::Result<Response> {
    let principal = api::studio(&request).await?;
    let ask: CandidateAsk = json::decode(api::body(&request), candidates::MAX_BODY_BYTES)?;
    let (_, created) = candidates::request(&principal, &api::trace(&request), id, ask).await?;
    let status = if created { StatusCode::CREATED } else { StatusCode::OK };
    Ok((status, Json(studio_conversations::show(&principal, id).await?))
        .into_response()
        .with_header("cache-control", "no-store"))
}
