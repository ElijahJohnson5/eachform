use eachform_protocol::PreviewData;
use laravel::http::Created;
use laravel::prelude::*;
use serde_json::json;

use crate::actions::{publish_policies, studio};
use crate::http::api;
use crate::models::Environment;
use crate::support::errors::OrNotFound;
use crate::support::json as input;

pub(crate) const MAX_EXCHANGE_BYTES: usize = 4096;

/// `POST /api/v1/studio/sessions` exchanges a host-attested tenant admin identity.
pub async fn store(request: Request) -> laravel::Result<Response> {
    let broker = api::studio_broker(&request).await?;
    let claims = input::decode(api::body(&request), MAX_EXCHANGE_BYTES)?;
    let session = studio::exchange(&broker, &claims).await?;
    Ok(Created(session).with_header("cache-control", "no-store"))
}

/// `GET /api/v1/studio/capabilities` reports contract readiness for the session's tenant, and how
/// Studio may preview drafts (the environment's publish policy `preview.data`, ADR-0028/0030).
pub async fn show(request: Request) -> laravel::Result<Response> {
    let principal = api::studio(&request).await?;
    let environment = Environment::find(principal.environment_id).await?.or_not_found()?;
    let policy = publish_policies::current(&environment).await?.policy;
    let data = policy.preview.map_or(PreviewData::LiveReadOnly, |preview| preview.data);
    Ok(Json(json!({
        "appId": principal.app_slug,
        "environmentId": principal.environment_id,
        "tenantId": principal.tenant_external_id,
        "actorId": principal.actor_id,
        "contractDigest": principal.contract_digest,
        "preview": { "data": data },
    }))
    .with_header("cache-control", "no-store"))
}
