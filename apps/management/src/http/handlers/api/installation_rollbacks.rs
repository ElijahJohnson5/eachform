use laravel::prelude::*;
use serde_json::Value;

use crate::actions::installations::{self, MAX_BODY_BYTES, Reason};
use crate::http::api;
use crate::http::handlers::api::installations::InstallationPath;
use crate::support::json;

/// `POST …/installations/{tenant}/{feature}/rollback`: the previous artifact, as a new generation.
pub async fn store(Params(path): Params<InstallationPath>, request: Request) -> laravel::Result<Json<Value>> {
    let (member, trace) = api::member(&request).await?;
    let reason: Reason = json::decode(api::body(&request), MAX_BODY_BYTES)?;
    let installation = installations::rollback(&member, &trace, path.parts(), reason).await?;

    Ok(Json(installations::view(&installation).await?))
}
