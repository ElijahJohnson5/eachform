//! Tenant mappings (E7-d): `GET …/environments/{env}/tenants`, `PUT …/tenants/{tenant}`.

use laravel::prelude::*;
use serde::Deserialize;
use serde_json::{Value, json};

use crate::actions::tenant_mappings::{self, TenantMapping};
use crate::http::api;
use crate::http::handlers::api::installations::EnvironmentPath;
use crate::support::json;

/// Path of `…/apps/{app}/environments/{env}/tenants/{tenant}`.
#[derive(Debug, Deserialize)]
pub struct TenantPath {
    pub app: String,
    pub environment: String,
    pub tenant: String,
}

/// `GET …/tenants` (any member): the environment's mapped tenants, by external id.
pub async fn index(Params(path): Params<EnvironmentPath>, request: Request) -> laravel::Result<Json<Value>> {
    let (member, _) = api::member(&request).await?;
    let tenants = tenant_mappings::list(&member, &path.app, &path.environment).await?;
    Ok(Json(json!({
        "app": path.app,
        "environment": path.environment,
        "tenants": tenants,
    })))
}

/// `PUT …/tenants/{tenant}` (`installations:write`; `studio` also needs `apps:write`): maps the
/// tenant into a test environment, idempotently. 201 when it was new, 200 when it was mapped.
pub async fn update(
    Params(path): Params<TenantPath>,
    request: Request,
) -> laravel::Result<(StatusCode, Json<tenant_mappings::TenantView>)> {
    let (member, trace) = api::member(&request).await?;
    let body = api::body(&request);
    let mapping: TenantMapping = if body.is_empty() {
        TenantMapping::default()
    } else {
        json::decode(body, tenant_mappings::MAX_BODY_BYTES)?
    };
    let (tenant, created) =
        tenant_mappings::map(&member, &trace, (&path.app, &path.environment, &path.tenant), &mapping).await?;
    let status = if created { StatusCode::CREATED } else { StatusCode::OK };
    Ok((status, Json(tenant)))
}
