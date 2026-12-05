//! Provider suites (ADR-0026): `…/features/{feature}/suites`, pushed by publishers.

use laravel::prelude::*;
use serde_json::{Value, json};

use crate::actions::guard_suites;
use crate::http::api;

/// `POST /api/v1/apps/{app}/features/{feature}/suites`: the body is the suite's fixture document.
pub async fn store(Params((app, feature)): Params<(String, String)>, request: Request) -> laravel::Result<Response> {
    let (member, trace) = api::member(&request).await?;
    let fixtures = guard_suites::decode_body(api::body(&request))?;
    let (suite, created) = guard_suites::push(&member, &trace, &app, &feature, fixtures).await?;
    let status = if created { StatusCode::CREATED } else { StatusCode::OK };
    Ok((status, Json(json!(guard_suites::view(&app, &suite)))).into_response())
}

/// `GET /api/v1/apps/{app}/features/{feature}/suites`: the current suite of each hook.
pub async fn index(Params((app, feature)): Params<(String, String)>, request: Request) -> laravel::Result<Json<Value>> {
    let (member, _) = api::member(&request).await?;
    let suites = guard_suites::list(&member, &app, &feature).await?;
    Ok(Json(json!({
        "suites": suites.iter().map(|suite| guard_suites::view(&app, suite)).collect::<Vec<_>>(),
    })))
}
