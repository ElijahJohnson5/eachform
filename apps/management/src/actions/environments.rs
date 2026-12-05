//! Applications, environments and explicit tenant mappings (spec §6).

use laravel::db;
use laravel::model::{create, update};
use serde_json::json;

use crate::actions::access::{Member, Trace};
use crate::actions::audit;
use crate::models::{Ability, Environment, ExternalTenant, HostApplication, RuntimeInstance};
use crate::support::errors::RegistryError;

/// Registers an application in the member's organization (owners).
pub async fn create_application(
    member: &Member,
    trace: &Trace,
    name: &str,
    slug: &str,
) -> laravel::Result<HostApplication> {
    member.authorize(Ability::ManageEnvironments)?;
    if !HostApplication::is_valid_slug(slug) || name.trim().is_empty() || name.len() > 255 {
        return Err(RegistryError::invalid("Invalid application name or slug."));
    }

    db::transaction(async |_| {
        let application = create!(HostApplication {
            organization_id: member.organization_id,
            name: name.trim(),
            slug,
        })
        .await?;
        audit::record(
            &member.actor(),
            trace,
            audit::Change {
                action: "application.created",
                subject_type: "application",
                subject_id: application.id.to_string(),
                organization_id: Some(member.organization_id),
                application_id: Some(application.id),
                current: Some(json!({ "slug": application.slug })),
                ..Default::default()
            },
        )
        .await?;
        Ok(application)
    })
    .await
}

/// Creates an environment with a lease within bounds; only test environments may go below an hour.
pub async fn create(
    member: &Member,
    trace: &Trace,
    app: &str,
    name: &str,
    lease_seconds: i64,
    is_test: bool,
) -> laravel::Result<Environment> {
    member.authorize(Ability::ManageEnvironments)?;
    let application = member.application(app).await?;
    if !Environment::is_valid_name(name) {
        return Err(RegistryError::invalid("Invalid environment name."));
    }
    require_lease(lease_seconds, is_test)?;

    db::transaction(async |_| {
        let environment = create!(Environment {
            application_id: application.id,
            name,
            lease_seconds,
            is_test,
        })
        .await?;
        crate::actions::publish_policies::seed(&environment).await?;
        audit::record(
            &member.actor(),
            trace,
            audit::Change {
                action: "environment.created",
                subject_type: "environment",
                subject_id: environment.id.to_string(),
                organization_id: Some(member.organization_id),
                application_id: Some(application.id),
                environment_id: Some(environment.id),
                current: Some(json!({ "name": name, "leaseSeconds": lease_seconds, "isTest": is_test })),
                ..Default::default()
            },
        )
        .await?;
        Ok(environment)
    })
    .await
}

/// Changes an environment's lease; it applies from the next generation.
pub async fn set_lease(
    member: &Member,
    trace: &Trace,
    app: &str,
    name: &str,
    lease_seconds: i64,
) -> laravel::Result<Environment> {
    member.authorize(Ability::ManageEnvironments)?;
    let (application, mut environment) = member.environment(app, name).await?;
    require_lease(lease_seconds, environment.is_test)?;
    let previous = environment.lease_seconds;

    db::transaction(async |_| {
        update!(environment { lease_seconds }).await?;
        audit::record(
            &member.actor(),
            trace,
            audit::Change {
                action: "environment.lease_changed",
                subject_type: "environment",
                subject_id: environment.id.to_string(),
                organization_id: Some(member.organization_id),
                application_id: Some(application.id),
                environment_id: Some(environment.id),
                previous: Some(json!({ "leaseSeconds": previous })),
                current: Some(json!({ "leaseSeconds": lease_seconds })),
                ..Default::default()
            },
        )
        .await?;
        Ok(())
    })
    .await?;
    Ok(environment)
}

/// Maps a host tenant into an environment, explicitly; installations need the mapping.
pub async fn map_tenant(
    member: &Member,
    trace: &Trace,
    app: &str,
    environment: &str,
    external_id: &str,
    name: Option<&str>,
) -> laravel::Result<ExternalTenant> {
    member.authorize(Ability::Install)?;
    let (application, environment) = member.environment(app, environment).await?;
    if !ExternalTenant::is_valid_external_id(external_id) || name.is_some_and(|n| n.len() > 255) {
        return Err(RegistryError::invalid("Invalid tenant id or name."));
    }
    let existing = ExternalTenant::query()
        .filter(ExternalTenant::environment_id.eq(environment.id) & ExternalTenant::external_id.eq(external_id))
        .first()
        .await?;
    if let Some(existing) = existing {
        return Ok(existing);
    }

    db::transaction(async |_| {
        let tenant = create!(ExternalTenant {
            environment_id: environment.id,
            external_id,
            name: name.map(str::to_owned),
        })
        .await?;
        audit::record(
            &member.actor(),
            trace,
            audit::Change {
                action: "tenant.mapped",
                subject_type: "external_tenant",
                subject_id: tenant.id.to_string(),
                organization_id: Some(member.organization_id),
                application_id: Some(application.id),
                environment_id: Some(environment.id),
                current: Some(json!({ "externalId": external_id })),
                ..Default::default()
            },
        )
        .await?;
        Ok(tenant)
    })
    .await
}

fn require_lease(lease_seconds: i64, is_test: bool) -> laravel::Result<()> {
    if Environment::is_valid_lease(lease_seconds, is_test) {
        Ok(())
    } else {
        Err(RegistryError::invalid("The lease is outside the allowed range."))
    }
}

/// The member's applications, by slug.
pub async fn applications(member: &Member) -> laravel::Result<Vec<HostApplication>> {
    HostApplication::query()
        .filter(HostApplication::organization_id.eq(member.organization_id))
        .order_by(HostApplication::slug.asc())
        .get()
        .await
}

/// An application's environments, by name.
pub async fn list(application: &HostApplication) -> laravel::Result<Vec<Environment>> {
    Environment::query()
        .filter(Environment::application_id.eq(application.id))
        .order_by(Environment::name.asc())
        .get()
        .await
}

/// The tenants mapped into an environment, by external id.
pub async fn tenants(environment: &Environment) -> laravel::Result<Vec<ExternalTenant>> {
    ExternalTenant::query()
        .filter(ExternalTenant::environment_id.eq(environment.id))
        .order_by(ExternalTenant::external_id.asc())
        .get()
        .await
}

/// The runtime instances that acknowledged for an environment, most recently seen first.
pub async fn runtime_instances(environment: &Environment) -> laravel::Result<Vec<RuntimeInstance>> {
    RuntimeInstance::query()
        .filter(RuntimeInstance::environment_id.eq(environment.id))
        .order_by(RuntimeInstance::last_seen_at.desc())
        .limit(100)
        .get()
        .await
}
