//! A build's provider evidence (ADR-0026): what its suites gave on its artifact, and whether the
//! artifact can be approved.

use laravel::prelude::*;
use laravel::str::Uuid;
use serde_json::{Value, json};

use crate::actions::{builds, guard_evidence};
use crate::http::api;
use crate::models::{Ability, Artifact};
use crate::support::errors::OrNotFound;

/// `GET /api/v1/builds/{id}/evidence`.
pub async fn show(Params(id): Params<Uuid>, request: Request) -> laravel::Result<Json<Value>> {
    let (member, _) = api::member(&request).await?;
    member.authorize(Ability::View)?;
    let run = builds::find(&member, id).await?;
    let Some(digest) = run.artifact_digest.as_deref() else {
        return Ok(Json(
            json!({ "buildId": run.id, "artifactDigest": null, "evidence": [], "approval": null }),
        ));
    };
    let artifact = Artifact::first_where(Artifact::digest.eq(digest))
        .await?
        .or_not_found()?;
    let evidence = guard_evidence::of_artifact(artifact.id).await?;
    Ok(Json(json!({
        "buildId": run.id,
        "artifactDigest": artifact.digest,
        "evidence": evidence.iter().map(guard_evidence::view).collect::<Vec<_>>(),
        "approval": guard_evidence::status(&artifact, run.environment_id).await?,
    })))
}
