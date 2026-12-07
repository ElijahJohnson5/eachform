//! Installations: the desired artifact, grants and state of a feature for one mapped tenant
//! (contracts §8). Every change audits and queues a new snapshot generation in one transaction.

use std::collections::BTreeMap;

use laravel::db;
use laravel::model::{create, update};
use serde::Deserialize;
use serde_json::{Value, json};

use crate::actions::access::{Actor, Member, Trace};
pub use crate::actions::installation_rules::require_compatible;
use crate::actions::installation_rules::{names, operations, optional_reason, require_reason, require_unmoved};
use crate::actions::{audit, contracts, drafts, installation_history, region_occupancy, snapshots};
use crate::eachform::guards;
use crate::models::{
    Ability, Artifact, DesiredState, Environment, ExternalTenant, Feature, HostApplication, Installation, TurnedOffBy,
};
use crate::support::digest;
use crate::support::errors::{OrNotFound, RegistryError};
use crate::support::names::Names;

pub const MAX_BODY_BYTES: usize = 64 * 1024;

/// `PUT …/installations/{tenant}/{feature}`.
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct DesiredInstallation {
    pub artifact_digest: String,
    pub grants: Vec<String>,
    #[serde(default)]
    pub collections: Vec<String>,
    /// Record operations per collection (ADR-0017): `Some` sets exactly these (empty: none);
    /// `None` keeps the installation's current ones for the collections still granted (the
    /// management UI's install form, which does not show them yet).
    #[serde(default)]
    pub collection_operations: Option<BTreeMap<String, Vec<String>>>,
}

/// `POST …/disable` and `…/rollback`.
#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Reason {
    pub reason: String,
    /// The artifact digest the person saw installed (the API's `If-Match`): the change is
    /// refused (412) when the installation moved since.
    #[serde(skip)]
    pub expected_artifact: Option<String>,
}

impl Reason {
    pub fn new(reason: String) -> Self {
        Self {
            reason,
            expected_artifact: None,
        }
    }
}

/// The scope an installation lives in, resolved from the member's organization.
pub(crate) struct Target {
    pub(crate) organization_id: laravel::str::Uuid,
    pub(crate) application: HostApplication,
    pub(crate) environment: Environment,
    pub(crate) tenant: ExternalTenant,
    pub(crate) feature: Feature,
}

/// Which features a provider change may name: installing and rolling back reach the provider's
/// features only; turning off and on also reach a tenant's own feature (ADR-0043).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Reach {
    Provider,
    AlsoTenantMade,
}

/// Installs (or moves) a feature for a tenant at an approved artifact with the given grants.
pub async fn put(
    member: &Member,
    trace: &Trace,
    scope: (&str, &str, &str, &str),
    desired: DesiredInstallation,
) -> laravel::Result<Installation> {
    put_with_reason(member, trace, scope, desired, None).await
}

/// [`put`], with an optional reason (at most 1000 characters) for the audit log. The signed-in
/// UI asks for one; the API body (`installation-request`) has none.
pub async fn put_with_reason(
    member: &Member,
    trace: &Trace,
    (app, environment, tenant, feature): (&str, &str, &str, &str),
    desired: DesiredInstallation,
    reason: Option<&str>,
) -> laravel::Result<Installation> {
    member.authorize(Ability::Install)?;
    let target = target(member, (app, environment, tenant, feature), Reach::Provider).await?;
    apply(
        &member.actor(),
        member.organization_id,
        trace,
        target,
        desired,
        reason,
        Some(member),
    )
    .await
}

/// Installs an artifact as `actor` (the publish policy's system actor `policy:<digest>`, or a
/// publisher already authorized to install), with exactly the checks and effects of [`put_with_reason`]
/// but the Console's `installation.install` guard: a publisher's approval was guarded by
/// `publication.approve`, and a policy's own install is the tenant's, not a provider's.
pub async fn put_as(
    actor: &Actor,
    trace: &Trace,
    (environment, tenant, feature): (&Environment, &ExternalTenant, &Feature),
    desired: DesiredInstallation,
    reason: Option<&str>,
) -> laravel::Result<Installation> {
    let application = contracts::application_of(environment).await?;
    let target = Target {
        organization_id: application.organization_id,
        application,
        environment: environment.clone(),
        tenant: tenant.clone(),
        feature: feature.clone(),
    };
    apply(actor, target.organization_id, trace, target, desired, reason, None).await
}

async fn apply(
    actor: &Actor,
    organization_id: laravel::str::Uuid,
    trace: &Trace,
    target: Target,
    desired: DesiredInstallation,
    reason: Option<&str>,
    guarded_for: Option<&Member>,
) -> laravel::Result<Installation> {
    let audit_as = Recorder {
        actor: actor.clone(),
        organization_id,
    };
    digest::require_digest(&desired.artifact_digest)?;

    let artifact = Artifact::query()
        .filter(
            Artifact::digest.eq(desired.artifact_digest.as_str())
                & Artifact::application_id.eq(target.application.id)
                & Artifact::feature_id.eq(target.feature.id),
        )
        .first()
        .await?
        .filter(|artifact| artifact.scope_tenant_id.is_none_or(|tenant| tenant == target.tenant.id))
        .ok_or_else(|| RegistryError::invalid("No artifact of this feature has that digest."))?;
    if !artifact.is_approved() {
        return Err(RegistryError::conflict("The artifact is not approved."));
    }
    let grants = names(&desired.grants, "grants")?;
    let collections = names(&desired.collections, "collections")?;
    let requested_operations = desired
        .collection_operations
        .as_ref()
        .map(|requested| operations(requested, &collections))
        .transpose()?;
    let reason = optional_reason(reason)?;
    if !grants.is_subset_of(&artifact.requested_permissions()) {
        return Err(RegistryError::invalid(
            "Grants must be permissions the manifest requests.",
        ));
    }
    if !collections.is_subset_of(&artifact.collections) {
        return Err(RegistryError::invalid(
            "Collections must be collections the feature declares.",
        ));
    }

    db::transaction(async |_| {
        let environment = contracts::lock_environment(&target.environment).await?;
        require_compatible(&environment, &artifact).await?;
        require_region_free(&environment, &target, &artifact).await?;
        let existing = find(&target).await?;
        let collection_operations = requested_operations.clone().unwrap_or_else(|| {
            existing
                .as_ref()
                .map(|current| current.collection_operations.within(&collections))
                .unwrap_or_default()
        });
        let unchanged = existing.as_ref().is_some_and(|installation| {
            installation.artifact_id == artifact.id
                && installation.grants == grants
                && installation.collections == collections
                && installation.collection_operations == collection_operations
                && installation.desired_state == DesiredState::Enabled
        });
        if let Some(member) = guarded_for.filter(|_| !unchanged) {
            guards::check(member, guards::install(trace, &target, &artifact, &grants)).await?;
        }

        let installation = match existing {
            None => {
                create!(Installation {
                    environment_id: environment.id,
                    tenant_id: target.tenant.id,
                    feature_id: target.feature.id,
                    artifact_id: artifact.id,
                    previous_artifact_id: None::<laravel::str::Uuid>,
                    grants: grants.clone(),
                    collections: collections.clone(),
                    collection_operations: collection_operations.clone(),
                    desired_state: DesiredState::Enabled,
                })
                .await?
            }
            Some(mut installation) => {
                if unchanged {
                    return Ok(installation);
                }
                let previous_artifact_id = if installation.artifact_id == artifact.id {
                    installation.previous_artifact_id
                } else {
                    Some(installation.artifact_id)
                };
                let before = summary(&installation).await?;
                update!(installation {
                    artifact_id: artifact.id,
                    previous_artifact_id,
                    grants: grants.clone(),
                    collections: collections.clone(),
                    collection_operations: collection_operations.clone(),
                    desired_state: DesiredState::Enabled,
                    turned_off_by: None::<TurnedOffBy>,
                    turned_off_at: None::<laravel::time::Timestamp>,
                    turned_off_actor: None::<String>,
                })
                .await?;
                record(
                    &audit_as,
                    trace,
                    &target,
                    &installation,
                    "installation.updated",
                    Some(before),
                    reason.clone(),
                )
                .await?;
                snapshots::enqueue(&environment, "installation.updated").await?;
                return Ok(installation);
            }
        };

        record(
            &audit_as,
            trace,
            &target,
            &installation,
            "installation.created",
            None,
            reason.clone(),
        )
        .await?;
        snapshots::enqueue(&environment, "installation.created").await?;
        Ok(installation)
    })
    .await
}

/// Disables an installation: its UI and guards leave the next snapshot generation. The provider
/// may also turn off a tenant's own feature (ADR-0043). Turning off what the tenant already
/// turned off makes it the provider's: from then on only the provider turns it on again.
pub async fn disable(
    member: &Member,
    trace: &Trace,
    scope: (&str, &str, &str, &str),
    reason: Reason,
) -> laravel::Result<Installation> {
    member.authorize(Ability::Install)?;
    let expected = reason.expected_artifact.clone();
    let reason = require_reason(&reason)?;
    let target = target(member, scope, Reach::AlsoTenantMade).await?;

    db::transaction(async |_| {
        let environment = contracts::lock_environment(&target.environment).await?;
        let mut installation = find(&target).await?.or_missing("installation")?;
        require_unmoved(&installation, expected.as_deref()).await?;
        if installation.turned_off_by == Some(TurnedOffBy::Provider) {
            return Ok(installation);
        }
        let before = summary(&installation).await?;
        update!(installation {
            desired_state: DesiredState::Disabled,
            turned_off_by: Some(TurnedOffBy::Provider),
            turned_off_at: Some(laravel::now().timestamp()),
            turned_off_actor: Some(member.actor().id),
        })
        .await?;
        record(
            &Recorder::of(member),
            trace,
            &target,
            &installation,
            "installation.disabled",
            Some(before),
            Some(reason.clone()),
        )
        .await?;
        snapshots::enqueue(&environment, "installation.disabled").await?;
        Ok(installation)
    })
    .await
}

/// Rolls back to the previously installed artifact, published as a new, higher generation.
/// Rolls an installation back to its previous artifact. The desired state is kept (security
/// review P3X-12): an installation disabled during an incident stays disabled until someone
/// installs or enables it on purpose.
pub async fn rollback(
    member: &Member,
    trace: &Trace,
    (app, environment, tenant, feature): (&str, &str, &str, &str),
    reason: Reason,
) -> laravel::Result<Installation> {
    member.authorize(Ability::Install)?;
    let expected = reason.expected_artifact.clone();
    let reason = require_reason(&reason)?;
    let target = target(member, (app, environment, tenant, feature), Reach::Provider).await?;

    db::transaction(async |_| {
        let environment = contracts::lock_environment(&target.environment).await?;
        let mut installation = find(&target).await?.or_missing("installation")?;
        require_unmoved(&installation, expected.as_deref()).await?;
        let previous_id = installation
            .previous_artifact_id
            .ok_or_else(|| RegistryError::conflict("There is no previous artifact to roll back to."))?;
        let previous = Artifact::find(previous_id).await?.or_not_found()?;
        if !previous.is_approved() {
            return Err(RegistryError::conflict("The previous artifact is not approved."));
        }
        require_compatible(&environment, &previous).await?;
        // A turned-off installation stays off and holds no region or menu (ADR-0043): turning it
        // on again checks then.
        if installation.desired_state == DesiredState::Enabled {
            require_region_free(&environment, &target, &previous).await?;
        }
        let collections = Names::new(
            installation
                .collections
                .as_slice()
                .iter()
                .filter(|c| previous.collections.contains(c))
                .cloned(),
        );
        let collection_operations = installation.collection_operations.within(&collections);
        let grants = Names::new(
            installation
                .grants
                .as_slice()
                .iter()
                .filter(|g| previous.requested_permissions().contains(g))
                .cloned(),
        );

        let before = summary(&installation).await?;
        update!(installation {
            artifact_id: previous.id,
            previous_artifact_id: Some(installation.artifact_id),
            grants,
            collections,
            collection_operations,
        })
        .await?;
        record(
            &Recorder::of(member),
            trace,
            &target,
            &installation,
            "installation.rolled_back",
            Some(before),
            Some(reason.clone()),
        )
        .await?;
        snapshots::enqueue(&environment, "installation.rolled_back").await?;
        Ok(installation)
    })
    .await
}

/// An installation as the API and UI show it: desired and observed state side by side.
pub async fn view(installation: &Installation) -> laravel::Result<Value> {
    let tenant = ExternalTenant::find(installation.tenant_id).await?.or_not_found()?;
    let feature = Feature::find(installation.feature_id).await?.or_not_found()?;
    let previous = match installation.previous_artifact_id {
        Some(id) => Artifact::find(id).await?.map(|artifact| artifact.digest),
        None => None,
    };
    let mut view = summary(installation).await?;
    view["id"] = json!(installation.id);
    view["tenant"] = json!(tenant.external_id);
    view["feature"] = json!(feature.slug);
    view["previousArtifact"] = json!(previous);
    if let Some(by) = installation.turned_off_by {
        view["turnedOffBy"] = json!(by);
    }
    view["observed"] = json!({
        "generation": installation.observed_generation,
        "artifact": installation.observed_artifact_digest,
        "at": installation.observed_at,
    });
    Ok(view)
}

/// The desired state of an installation, as audit events record it.
pub async fn summary(installation: &Installation) -> laravel::Result<Value> {
    let artifact = Artifact::find(installation.artifact_id).await?.or_not_found()?;
    Ok(json!({
        "artifact": artifact.digest,
        "version": artifact.version,
        "grants": installation.grants,
        "collections": installation.collections,
        "collectionOperations": installation.collection_operations,
        "state": installation.desired_state,
    }))
}

pub(crate) async fn target(
    member: &Member,
    (app, environment, tenant, feature): (&str, &str, &str, &str),
    reach: Reach,
) -> laravel::Result<Target> {
    let (application, environment) = member.environment(app, environment).await?;
    let feature = match reach {
        Reach::Provider => drafts::find_feature(&application, feature).await?,
        // A tenant's own feature belongs to the environment it was made in.
        Reach::AlsoTenantMade => drafts::find_console_feature(&application, feature)
            .await?
            .filter(|feature| feature.owner_environment_id.is_none_or(|id| id == environment.id)),
    }
    .or_missing("feature")?;
    let tenant = ExternalTenant::query()
        .filter(ExternalTenant::environment_id.eq(environment.id) & ExternalTenant::external_id.eq(tenant))
        .first()
        .await?
        .ok_or_else(|| RegistryError::invalid("The tenant is not mapped in this environment."))?;

    Ok(Target {
        organization_id: member.organization_id,
        application,
        environment,
        tenant,
        feature,
    })
}

pub(crate) async fn find(target: &Target) -> laravel::Result<Option<Installation>> {
    Installation::query()
        .filter(
            Installation::environment_id.eq(target.environment.id)
                & Installation::tenant_id.eq(target.tenant.id)
                & Installation::feature_id.eq(target.feature.id),
        )
        .first()
        .await
}

/// Who an installation change is audited as.
pub(crate) struct Recorder {
    pub(crate) actor: Actor,
    pub(crate) organization_id: laravel::str::Uuid,
}

impl Recorder {
    pub(crate) fn of(member: &Member) -> Self {
        Self {
            actor: member.actor(),
            organization_id: member.organization_id,
        }
    }
}

pub(crate) async fn record(
    recorder: &Recorder,
    trace: &Trace,
    target: &Target,
    installation: &Installation,
    action: &str,
    previous: Option<Value>,
    reason: Option<String>,
) -> laravel::Result<()> {
    installation_history::append(installation, action, None).await?;
    let mut current = summary(installation).await?;
    current["tenant"] = json!(target.tenant.external_id);
    current["feature"] = json!(target.feature.slug);
    audit::record(
        &recorder.actor,
        trace,
        audit::Change {
            action,
            subject_type: "installation",
            subject_id: installation.id.to_string(),
            organization_id: Some(recorder.organization_id),
            application_id: Some(target.application.id),
            environment_id: Some(target.environment.id),
            previous,
            current: Some(current),
            reason,
        },
    )
    .await?;
    Ok(())
}

/// Every installation of an environment.
pub async fn for_environment(environment: &Environment) -> laravel::Result<Vec<Installation>> {
    Installation::query()
        .filter(Installation::environment_id.eq(environment.id))
        .get()
        .await
}

/// Refuses an artifact that would give the tenant a second layout of a region (ADR-0031) or a
/// second profile of a menu (ADR-0041).
pub(crate) async fn require_region_free(
    environment: &Environment,
    target: &Target,
    artifact: &Artifact,
) -> laravel::Result<()> {
    match region_occupancy::conflict(
        environment,
        target.tenant.id,
        target.feature.id,
        artifact,
        region_occupancy::Reader::Provider,
    )
    .await?
    {
        Some(occupied) => Err(occupied.refusal()),
        None => Ok(()),
    }
}
