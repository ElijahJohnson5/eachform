//! Checking an installation before it is made (`unreachable_ui`): warnings only, nothing stored.

use laravel::prelude::*;
use serde_json::Value;

use crate::actions::installation_checks::{self, InstallationCheck, MAX_BODY_BYTES};
use crate::http::api;
use crate::http::handlers::api::installations::EnvironmentPath;
use crate::support::json;

/// `POST …/environments/{env}/installation-checks` (any member): `{feature, artifactDigest,
/// grants}` in the body; the UI that installing it so would never show, as `warnings`.
pub async fn store(Params(path): Params<EnvironmentPath>, request: Request) -> laravel::Result<Json<Value>> {
    let (member, _) = api::member(&request).await?;
    let check: InstallationCheck = json::decode(api::body(&request), MAX_BODY_BYTES)?;
    Ok(Json(
        installation_checks::check(&member, &path.app, &path.environment, &check).await?,
    ))
}
