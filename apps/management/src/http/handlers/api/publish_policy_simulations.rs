//! Simulating a draft publish policy (ADR-0027) over the environment's latest decisions.

use laravel::prelude::*;
use serde_json::{Value, json};

use crate::actions::decision_log;
use crate::http::api;
use crate::http::handlers::api::installations::EnvironmentPath;

/// `POST …/environments/{env}/publish-policy/simulate`: the draft document in the body; nothing
/// is stored.
pub async fn store(Params(path): Params<EnvironmentPath>, request: Request) -> laravel::Result<Json<Value>> {
    let (member, _) = api::member(&request).await?;
    let simulation = decision_log::simulate(&member, &path.app, &path.environment, api::body(&request)).await?;
    Ok(Json(json!(simulation)))
}
