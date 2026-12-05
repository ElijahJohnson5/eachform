//! An environment's publish policy (ADR-0027), with a CLI token: any member reads it; a
//! publisher (the `approve` ability, who could otherwise approve each request by hand) sets it.

use laravel::prelude::*;
use serde_json::{Value, json};

use crate::actions::publish_policies;
use crate::http::api;
use crate::http::handlers::api::installations::EnvironmentPath;

/// `GET …/environments/{env}/publish-policy`.
pub async fn show(Params(path): Params<EnvironmentPath>, request: Request) -> laravel::Result<Json<Value>> {
    let (member, _) = api::member(&request).await?;
    let (environment, current) = publish_policies::show(&member, &path.app, &path.environment).await?;
    Ok(Json(publish_policies::view(&environment, &current)?))
}

/// `PUT …/environments/{env}/publish-policy`: 201 with a new revision, 200 when unchanged.
pub async fn update(Params(path): Params<EnvironmentPath>, request: Request) -> laravel::Result<Response> {
    let (member, trace) = api::member(&request).await?;
    let (revision, created) =
        publish_policies::put(&member, &trace, &path.app, &path.environment, api::body(&request)).await?;
    let status = if created { StatusCode::CREATED } else { StatusCode::OK };
    Ok((status, Json(publish_policies::revision_view(&revision))).into_response())
}

/// `GET …/environments/{env}/publish-policy/revisions`: every revision, newest first.
pub async fn revisions(Params(path): Params<EnvironmentPath>, request: Request) -> laravel::Result<Json<Value>> {
    let (member, _) = api::member(&request).await?;
    let revisions = publish_policies::history(&member, &path.app, &path.environment).await?;
    let views: Vec<Value> = revisions.iter().map(publish_policies::revision_view).collect();
    Ok(Json(json!({ "revisions": views })))
}

/// `GET …/environments/{env}/publish-policy/presets`: the built-in presets as documents.
pub async fn presets(Params(path): Params<EnvironmentPath>, request: Request) -> laravel::Result<Json<Value>> {
    let (member, _) = api::member(&request).await?;
    publish_policies::show(&member, &path.app, &path.environment).await?;
    Ok(Json(json!({
        "review-everything": eachform_protocol::review_everything_policy(),
        "recommended": eachform_protocol::recommended_policy(Vec::new()),
        "open": eachform_protocol::open_policy(),
    })))
}
