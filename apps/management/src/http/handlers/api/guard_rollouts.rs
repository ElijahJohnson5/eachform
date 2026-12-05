//! The host's guard rollout reports (ADR-0021, ADR-0026): `…/environments/{env}/guard-rollouts`.

use laravel::prelude::*;
use serde_json::Value;

use crate::actions::guard_rollouts::{self, Reporter, RolloutReport};
use crate::http::api::{self, Caller};
use crate::http::handlers::api::installations::EnvironmentPath;
use crate::support::json;

/// `POST /api/v1/apps/{app}/environments/{environment}/guard-rollouts`: from an operator's CLI
/// token (Install ability) or from the host itself, with its environment's Studio broker carrying
/// `guard-rollouts:report`. 201 for a new report; 200 for a report id seen before.
pub async fn store(
    Params(path): Params<EnvironmentPath>,
    request: Request,
) -> laravel::Result<(StatusCode, Json<Value>)> {
    let caller = api::rollout_reporter(&request).await?;
    let trace = api::trace(&request);
    let body: RolloutReport = json::decode(api::body(&request), guard_rollouts::MAX_BODY_BYTES)?;
    let reporter = match &caller {
        Caller::Member(member) => Reporter::Member(member),
        Caller::Host(credential) => Reporter::Host(credential),
    };
    let (tenant, rollout, created) =
        guard_rollouts::report(reporter, &trace, &path.app, &path.environment, body).await?;
    let status = if created { StatusCode::CREATED } else { StatusCode::OK };
    Ok((status, Json(guard_rollouts::view(&tenant.external_id, &rollout))))
}
