//! Provider side of Studio publishing (ADR-0020): offering trusted revisions and deciding tenant
//! publication requests, with a CLI token (engineer offers; publisher approves or refuses).

use laravel::prelude::*;
use laravel::str::Uuid;
use serde::Deserialize;
use serde_json::{Value, json};

use crate::actions::publication_requests::{self, Approval, Refusing};
use crate::actions::studio_offers::{self, OfferRequest};
use crate::http::api;
use crate::http::handlers::api::installations::EnvironmentPath;
use crate::support::json;

#[derive(Debug, Deserialize)]
pub struct RequestPath {
    pub app: String,
    pub environment: String,
    pub id: Uuid,
}

/// `POST …/environments/{env}/studio-offers`.
pub async fn offer(Params(path): Params<EnvironmentPath>, request: Request) -> laravel::Result<Response> {
    let (member, trace) = api::member(&request).await?;
    let body: OfferRequest = json::decode(api::body(&request), studio_offers::MAX_BODY_BYTES)?;
    let (offer, created) = studio_offers::offer(&member, &trace, &path.app, &path.environment, body).await?;
    let status = if created { StatusCode::CREATED } else { StatusCode::OK };
    Ok((status, Json(json!(offer))).into_response())
}

/// `GET …/environments/{env}/publication-requests`.
pub async fn index(Params(path): Params<EnvironmentPath>, request: Request) -> laravel::Result<Json<Value>> {
    let (member, _) = api::member(&request).await?;
    let mut views = Vec::new();
    for request in publication_requests::list(&member, &path.app, &path.environment).await? {
        views.push(publication_requests::view(&request).await?);
    }
    Ok(Json(json!({ "requests": views })))
}

/// `POST …/publication-requests/{id}/approve`.
pub async fn approve(Params(path): Params<RequestPath>, request: Request) -> laravel::Result<Json<Value>> {
    let (member, trace) = api::member(&request).await?;
    let approval: Approval = json::decode(api::body(&request), publication_requests::MAX_BODY_BYTES)?;
    let approved = Box::pin(publication_requests::approve(
        &member,
        &trace,
        &path.app,
        &path.environment,
        path.id,
        approval,
    ))
    .await?;
    Ok(Json(publication_requests::view(&approved).await?))
}

/// `POST …/publication-requests/{id}/refuse`.
pub async fn refuse(Params(path): Params<RequestPath>, request: Request) -> laravel::Result<Json<Value>> {
    let (member, trace) = api::member(&request).await?;
    let refusing: Refusing = json::decode(api::body(&request), publication_requests::MAX_BODY_BYTES)?;
    let refused =
        publication_requests::refuse(&member, &trace, &path.app, &path.environment, path.id, refusing).await?;
    Ok(Json(publication_requests::view(&refused).await?))
}
