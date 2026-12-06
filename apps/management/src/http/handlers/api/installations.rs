use eachform_protocol::InstallationRequest;
use laravel::prelude::*;
use serde::Deserialize;
use serde_json::{Value, json};

use crate::actions::installation_checks;
use crate::actions::installations::{self, DesiredInstallation, MAX_BODY_BYTES};
use crate::actions::unreachable_ui::Context;
use crate::http::api;
use crate::models::Ability;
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

/// Path of `…/apps/{app}/environments/{env}/installations`.
#[derive(Debug, Deserialize)]
pub struct EnvironmentPath {
    pub app: String,
    pub environment: String,
}

/// `GET …/installations` (any member): every installation of the environment, desired and
/// observed state side by side (`installation-state` documents), and `warnings`: the UI of each
/// that the runtime always withholds for a permission (`unreachable_ui`, with its `tenant`).
pub async fn index(Params(path): Params<EnvironmentPath>, request: Request) -> laravel::Result<Json<Value>> {
    let (member, _) = api::member(&request).await?;
    member.authorize(Ability::View)?;
    let (application, environment) = member.environment(&path.app, &path.environment).await?;
    let context = Context::of(&environment).await?;
    let mut views = Vec::new();
    let mut warnings = Vec::new();
    for installation in installations::for_environment(&environment).await? {
        let view = installations::view(&installation).await?;
        if let Some(context) = &context {
            for finding in installation_checks::of_installation(context, &installation).await? {
                let mut warning = json!(finding);
                warning["tenant"] = view["tenant"].clone();
                warnings.push(warning);
            }
        }
        views.push(view);
    }
    Ok(Json(json!({
        "app": application.slug,
        "environment": environment.name,
        "generation": environment.last_generation,
        "installations": views,
        "warnings": warnings,
    })))
}

/// `PUT …/installations/{tenant}/{feature}`: sets the desired artifact, grants, collections and
/// collection operations (ADR-0017; absent: none).
pub async fn update(Params(path): Params<InstallationPath>, request: Request) -> laravel::Result<Json<Value>> {
    let (member, trace) = api::member(&request).await?;
    let desired: InstallationRequest = json::document(api::body(&request), MAX_BODY_BYTES)?;
    let desired = DesiredInstallation {
        artifact_digest: desired.artifact_digest,
        grants: desired.grants,
        collections: desired.collections,
        // The API is explicit: an absent member grants no operations.
        collection_operations: Some(
            desired
                .collection_operations
                .unwrap_or_default()
                .into_iter()
                .map(|(collection, operations)| {
                    (
                        collection,
                        operations.into_iter().map(|op| op.name().to_owned()).collect(),
                    )
                })
                .collect(),
        ),
    };
    let installation = installations::put(&member, &trace, path.parts(), desired).await?;

    Ok(Json(installations::view(&installation).await?))
}
