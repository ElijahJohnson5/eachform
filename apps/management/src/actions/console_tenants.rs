//! Naming a mapped tenant in the Console. Hosts often map tenants by id alone, and the Console
//! then shows that id wherever the tenant appears; a publisher or owner gives it the name people
//! know it by. Only the display name changes: the external id, installations and Studio access
//! stay as they are. Audited like every change.

use laravel::db;
use laravel::model::update;
use serde_json::json;

use crate::actions::access::{Member, Trace};
use crate::actions::audit;
use crate::models::{Ability, ExternalTenant};
use crate::support::errors::{OrNotFound, RegistryError};

/// The longest name the Console keeps (the column and the mapping form allow 255).
pub const MAX_NAME: usize = 255;

/// Renames tenant `external_id` of the member's `app`/`environment` (Install ability: publishers
/// and owners). Another organization's, application's or environment's tenant is not found.
pub async fn rename(
    member: &Member,
    trace: &Trace,
    (app, environment, external_id): (&str, &str, &str),
    name: &str,
) -> laravel::Result<ExternalTenant> {
    member.authorize(Ability::Install)?;
    let (application, environment) = member.environment(app, environment).await?;
    let tenant = ExternalTenant::query()
        .filter(ExternalTenant::environment_id.eq(environment.id) & ExternalTenant::external_id.eq(external_id))
        .first()
        .await?
        .or_missing("tenant")?;
    let name = name.trim();
    if name.is_empty() || name.chars().count() > MAX_NAME || name.chars().any(char::is_control) {
        return Err(RegistryError::invalid(format!(
            "A name is 1 to {MAX_NAME} characters of plain text."
        )));
    }
    if tenant.name.as_deref() == Some(name) {
        return Ok(tenant);
    }
    db::transaction(async |_| {
        let mut tenant = tenant.clone();
        let previous = tenant.name.clone();
        update!(tenant {
            name: Some(name.to_owned())
        })
        .await?;
        audit::record(
            &member.actor(),
            trace,
            audit::Change {
                action: "tenant.renamed",
                subject_type: "external_tenant",
                subject_id: tenant.id.to_string(),
                organization_id: Some(member.organization_id),
                application_id: Some(application.id),
                environment_id: Some(environment.id),
                previous: Some(json!({ "externalId": tenant.external_id, "name": previous })),
                current: Some(json!({ "externalId": tenant.external_id, "name": tenant.name })),
                ..Default::default()
            },
        )
        .await?;
        Ok(tenant)
    })
    .await
}
