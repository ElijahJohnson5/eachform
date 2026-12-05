use eachform_protocol::InstallationChangeRequest;
use laravel::prelude::*;
use serde_json::Value;

use crate::actions::installations::{self, MAX_BODY_BYTES, Reason};
use crate::http::api;
use crate::http::handlers::api::installations::InstallationPath;
use crate::support::json;

/// `POST …/installations/{tenant}/{feature}/rollback`: the previous artifact, as a new generation.
/// With `If-Match: "<artifact digest>"` it is refused (412 `installation_moved`) when the
/// installation moved since the caller read it.
pub async fn store(Params(path): Params<InstallationPath>, request: Request) -> laravel::Result<Json<Value>> {
    let (member, trace) = api::member(&request).await?;
    let change: InstallationChangeRequest = json::document(api::body(&request), MAX_BODY_BYTES)?;
    let reason = Reason {
        reason: change.reason,
        expected_artifact: api::expected_artifact(&request)?,
    };
    let installation = installations::rollback(&member, &trace, path.parts(), reason).await?;

    Ok(Json(installations::view(&installation).await?))
}
