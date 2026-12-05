//! Tenant mappings over the API (E7-d): `eachform doctor` reads them, `eachform dev` maps the
//! project's dev tenant. Mapping through the API is for test environments only; a production
//! tenant is mapped in the Console, where the person sees what else the environment holds.

use laravel::str::Uuid;
use laravel::time::Timestamp;
use serde::{Deserialize, Serialize};

use crate::actions::access::{Member, Trace};
use crate::actions::{environments, studio};
use crate::models::{Ability, ExternalTenant};
use crate::support::errors::{OrNotFound, Refusal};

pub const MAX_BODY_BYTES: usize = 1024;

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TenantView {
    pub id: Uuid,
    pub external_id: String,
    pub name: Option<String>,
    pub studio_enabled: bool,
    pub created_at: Timestamp,
}

impl From<ExternalTenant> for TenantView {
    fn from(tenant: ExternalTenant) -> Self {
        Self {
            id: tenant.id,
            external_id: tenant.external_id,
            name: tenant.name,
            studio_enabled: tenant.studio_enabled,
            created_at: tenant.created_at,
        }
    }
}

/// `PUT …/tenants/{tenant}`: map it (idempotent) and, with `studio`, opt it in or out of Studio.
#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct TenantMapping {
    #[serde(default)]
    pub name: Option<String>,
    #[serde(default)]
    pub studio: Option<bool>,
}

/// The tenants mapped into `app`/`environment` (any member).
pub async fn list(member: &Member, app: &str, environment: &str) -> laravel::Result<Vec<TenantView>> {
    member.authorize(Ability::View)?;
    let (_, environment) = member.environment(app, environment).await?;
    Ok(environments::tenants(&environment)
        .await?
        .into_iter()
        .map(TenantView::from)
        .collect())
}

/// Maps `external_id` into a test environment (Install ability, `installations:write`); a Studio
/// opt-in or -out needs the owner's `apps:write` as in the Console. Returns whether it was new.
pub async fn map(
    member: &Member,
    trace: &Trace,
    (app, environment, external_id): (&str, &str, &str),
    mapping: &TenantMapping,
) -> laravel::Result<(TenantView, bool)> {
    member.authorize(Ability::Install)?;
    if mapping.studio.is_some() {
        member.authorize(Ability::ManageEnvironments)?;
    }
    let (_, target) = member.environment(app, environment).await?;
    if !target.is_test {
        return Err(Refusal::plain(
            "not_a_test_environment",
            "Tenants of a non-test environment are mapped in the Console.",
        ));
    }
    let existed = find(target.id, external_id).await?.is_some();
    environments::map_tenant(member, trace, app, environment, external_id, mapping.name.as_deref()).await?;
    if let Some(enabled) = mapping.studio {
        studio::set_eligibility(member, trace, app, environment, external_id, enabled).await?;
    }
    let tenant = find(target.id, external_id).await?.or_missing("tenant")?;
    Ok((TenantView::from(tenant), !existed))
}

async fn find(environment_id: Uuid, external_id: &str) -> laravel::Result<Option<ExternalTenant>> {
    ExternalTenant::query()
        .filter(ExternalTenant::environment_id.eq(environment_id) & ExternalTenant::external_id.eq(external_id))
        .first()
        .await
}
