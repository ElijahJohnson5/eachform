//! Refusing a reviewed request by id with a reason the tenant sees (ADR-0027).

use laravel::prelude::*;
use serde_json::Value;

use crate::actions::publication_requests::{self, Refusing};
use crate::http::api;
use crate::http::handlers::api::publication_requests::RequestPath;
use crate::support::json;

/// `POST …/environments/{env}/reviews/{id}/refuse` with `{ "reason": "…" }`.
pub async fn store(Params(path): Params<RequestPath>, request: Request) -> laravel::Result<Json<Value>> {
    let (member, trace) = api::member(&request).await?;
    let refusing: Refusing = json::decode(api::body(&request), publication_requests::MAX_BODY_BYTES)?;
    let refused =
        publication_requests::refuse(&member, &trace, &path.app, &path.environment, path.id, refusing).await?;
    Ok(Json(publication_requests::view(&refused).await?))
}
