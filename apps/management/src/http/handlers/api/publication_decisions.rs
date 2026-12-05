//! The publish policy's decision log (ADR-0027), with a CLI token (any member).

use laravel::prelude::*;
use laravel::str::Uuid;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

use crate::actions::decision_log::{self, Filters};
use crate::http::api;
use crate::http::handlers::api::installations::EnvironmentPath;

#[laravel::query]
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DecisionQuery {
    #[validate(max_length(128))]
    tenant: Option<String>,
    #[validate(max_length(64))]
    feature: Option<String>,
    #[validate(max_length(16))]
    outcome: Option<String>,
    #[validate(max_length(64))]
    rule: Option<String>,
    #[validate(max_length(16))]
    decided_by: Option<String>,
}

#[derive(Debug, Deserialize)]
pub struct DecisionPath {
    pub app: String,
    pub environment: String,
    pub id: Uuid,
}

/// `GET …/environments/{env}/publication-decisions`: newest first, at most 100, filtered by
/// `tenant`, `feature`, `outcome`, `rule` and `decidedBy`.
pub async fn index(
    Params(path): Params<EnvironmentPath>,
    Query(query): Query<DecisionQuery>,
    request: Request,
) -> laravel::Result<Json<Value>> {
    let (member, _) = api::member(&request).await?;
    let filters = Filters {
        tenant: query.tenant,
        feature: query.feature,
        outcome: query.outcome,
        rule: query.rule,
        decided_by: query.decided_by,
    };
    let (_, decisions) = decision_log::list(&member, &path.app, &path.environment, &filters).await?;
    let mut views = Vec::new();
    for decision in &decisions {
        views.push(decision_log::view(decision, false).await?);
    }
    Ok(Json(json!({ "decisions": views })))
}

/// `GET …/environments/{env}/publication-decisions/{id}`: with the change facts and evaluation.
pub async fn show(Params(path): Params<DecisionPath>, request: Request) -> laravel::Result<Json<Value>> {
    let (member, _) = api::member(&request).await?;
    let decision = decision_log::find(&member, &path.app, &path.environment, path.id).await?;
    Ok(Json(decision_log::view(&decision, true).await?))
}
