//! The provider's review queue (ADR-0027): the requests the publish policy sent to review,
//! decided by request id. The server resolves the binding and artifact each request stores.

use laravel::prelude::*;
use serde_json::{Value, json};

use crate::actions::publication_requests;
use crate::http::api;
use crate::http::handlers::api::installations::EnvironmentPath;

/// `GET …/environments/{env}/reviews`: requests waiting for a provider, oldest first.
pub async fn index(Params(path): Params<EnvironmentPath>, request: Request) -> laravel::Result<Json<Value>> {
    let (member, _) = api::member(&request).await?;
    let mut views = Vec::new();
    for request in publication_requests::waiting(&member, &path.app, &path.environment).await? {
        views.push(publication_requests::view(&request).await?);
    }
    Ok(Json(json!({ "reviews": views })))
}
