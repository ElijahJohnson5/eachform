//! The provider's review queue (ADR-0027): the requests the publish policy sent to review,
//! decided by request id. The server resolves the binding and artifact each request stores.

use laravel::prelude::*;
use serde_json::{Value, json};

use crate::actions::publication_requests;
use crate::http::api;
use crate::http::handlers::api::installations::EnvironmentPath;
use crate::http::handlers::api::publication_requests::RequestPath;

/// `GET …/environments/{env}/reviews`: requests waiting for a provider, oldest first.
pub async fn index(Params(path): Params<EnvironmentPath>, request: Request) -> laravel::Result<Json<Value>> {
    let (member, _) = api::member(&request).await?;
    let mut views = Vec::new();
    for request in publication_requests::waiting(&member, &path.app, &path.environment).await? {
        views.push(publication_requests::view(&request).await?);
    }
    Ok(Json(json!({ "reviews": views })))
}

/// `GET …/environments/{env}/reviews/{id}`: one request as a review shows it (any state).
pub async fn show(Params(path): Params<RequestPath>, request: Request) -> laravel::Result<Json<Value>> {
    let (member, _) = api::member(&request).await?;
    let (_, _, found) = publication_requests::find(&member, &path.app, &path.environment, path.id).await?;
    Ok(Json(publication_requests::view(&found).await?))
}
