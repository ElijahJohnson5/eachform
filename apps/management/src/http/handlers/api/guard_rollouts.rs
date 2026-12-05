//! The host's guard rollout reports (ADR-0021, ADR-0026): `…/environments/{env}/guard-rollouts`.

use laravel::http::Created;
use laravel::prelude::*;
use serde_json::Value;

use crate::actions::guard_rollouts::{self, RolloutReport};
use crate::http::api;
use crate::http::handlers::api::installations::EnvironmentPath;
use crate::support::json;

/// `POST /api/v1/apps/{app}/environments/{environment}/guard-rollouts`.
pub async fn store(Params(path): Params<EnvironmentPath>, request: Request) -> laravel::Result<Created<Value>> {
    let (member, trace) = api::member(&request).await?;
    let body: RolloutReport = json::decode(api::body(&request), guard_rollouts::MAX_BODY_BYTES)?;
    let (tenant, rollout) = guard_rollouts::report(&member, &trace, &path.app, &path.environment, body).await?;
    Ok(Created(guard_rollouts::view(&tenant.external_id, &rollout)))
}
