//! Turning an installation off and rolling it back: the provider's controls for an incident
//! (contracts §8). Both need a reason, refuse a change to an installation that moved since the
//! person looked (`If-Match`), audit, and queue a new snapshot generation in one transaction.

use laravel::db;
use laravel::model::update;

use crate::actions::access::{Member, Trace};
use crate::actions::installation_rules::{require_compatible, require_reason, require_unmoved};
use crate::actions::installations::{Reach, Reason, Recorder, find, record, require_region_free, summary, target};
use crate::actions::{contracts, snapshots};
use crate::models::{Ability, Artifact, DesiredState, Installation, TurnedOffBy};
use crate::support::errors::{OrNotFound, RegistryError};
use crate::support::names::Names;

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
