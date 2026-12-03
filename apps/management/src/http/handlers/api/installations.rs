use adaptive_protocol::InstallationRequest;
use laravel::prelude::*;
use serde::Deserialize;
use serde_json::Value;

use crate::actions::installations::{self, DesiredInstallation, MAX_BODY_BYTES};
use crate::http::api;
use crate::support::json;

/// Path of `…/apps/{app}/environments/{env}/installations/{tenant}/{feature}`.
#[derive(Debug, Deserialize)]
pub struct InstallationPath {
    pub app: String,
    pub environment: String,
    pub tenant: String,
    pub feature: String,
}

impl InstallationPath {
    pub fn parts(&self) -> (&str, &str, &str, &str) {
        (&self.app, &self.environment, &self.tenant, &self.feature)
    }
}

/// `PUT …/installations/{tenant}/{feature}`: sets the desired artifact, grants and collections.
pub async fn update(Params(path): Params<InstallationPath>, request: Request) -> laravel::Result<Json<Value>> {
    let (member, trace) = api::member(&request).await?;
    let desired: InstallationRequest = json::document(api::body(&request), MAX_BODY_BYTES)?;
    let desired = DesiredInstallation {
        artifact_digest: desired.artifact_digest,
        grants: desired.grants,
        collections: desired.collections,
    };
    let installation = installations::put(&member, &trace, path.parts(), desired).await?;

    Ok(Json(installations::view(&installation).await?))
}
