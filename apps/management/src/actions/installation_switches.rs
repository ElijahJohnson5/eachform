//! Turning an installation on again (ADR-0042). An installation turned off keeps its artifact,
//! grants and records; turning it on puts that same revision back. Who turned it off decides who
//! may turn it on: the provider's turn-off is a kill switch the tenant cannot undo, and the
//! tenant's own turn-off of its own feature is the tenant's to undo (the provider can keep it off,
//! not turn it on over the tenant). Turning on re-runs every check that still applies to a
//! revision that was approved and live before: it is still approved, the active contract still
//! satisfies it, and no other enabled feature of the tenant holds a region or menu it lays out
//! (a turned-off installation holds none, so another may have taken the place meanwhile).

use laravel::db;
use laravel::model::update;

use crate::actions::access::{Member, Trace};
use crate::actions::installation_rules::{require_reason, require_unmoved};
use crate::actions::installations::{self, Reach, Reason, Recorder};
use crate::actions::{contracts, region_occupancy, snapshots, studio_base};
use crate::models::{Ability, Artifact, DesiredState, Environment, Feature, Installation, TurnedOffBy};
use crate::support::errors::{OrNotFound, Refusal};

/// Why `installation` (of `feature`, turned off) cannot run its revision again for its tenant,
/// in words for `reader`; the artifact it turns on otherwise. The environment must be locked.
pub async fn require_can_turn_on(
    environment: &Environment,
    feature: &Feature,
    installation: &Installation,
    reader: region_occupancy::Reader,
) -> laravel::Result<Artifact> {
    let artifact = Artifact::find(installation.artifact_id).await?.or_not_found()?;
    let name = format!("\u{201c}{}\u{201d}", studio_base::feature_label(feature));
    let unavailable = |why: String| Refusal::plain("turn_on_unavailable", why);
    if !artifact.is_approved() {
        return Err(unavailable(format!(
            "{name} can\u{2019}t be turned on again: version {} is no longer approved. {}",
            artifact.version,
            kept(reader)
        )));
    }
    if installations::require_compatible(environment, &artifact).await.is_err() {
        return Err(unavailable(format!(
            "{name} can\u{2019}t be turned on again: version {} needs parts of the app the current application contract no longer provides. {}",
            artifact.version,
            kept(reader)
        )));
    }
    if let Some(occupied) = region_occupancy::conflict(
        environment,
        installation.tenant_id,
        installation.feature_id,
        &artifact,
        reader,
    )
    .await?
    {
        return Err(occupied.refusal());
    }
    Ok(artifact)
}

fn kept(reader: region_occupancy::Reader) -> &'static str {
    match reader {
        region_occupancy::Reader::Tenant => "Your records are kept.",
        region_occupancy::Reader::Provider => "Their records are kept.",
    }
}

/// Puts a turned-off installation's revision back (the caller checked it may, and records the
/// history row and the audit event) and queues a new snapshot generation. Returns the
/// installation's summary from before.
pub async fn turn_on(
    environment: &Environment,
    installation: &mut Installation,
    cause: &str,
) -> laravel::Result<serde_json::Value> {
    let before = installations::summary(installation).await?;
    update!(installation {
        desired_state: DesiredState::Enabled,
        turned_off_by: None::<TurnedOffBy>,
        turned_off_at: None::<laravel::time::Timestamp>,
        turned_off_actor: None::<String>,
    })
    .await?;
    snapshots::enqueue(environment, cause).await?;
    Ok(before)
}

/// `POST …/installations/{tenant}/{feature}/enable`: the provider turns an installation on
/// again at the revision it had. Refused for one the tenant turned off in Studio: it is theirs to
/// turn on.
pub async fn enable(
    member: &Member,
    trace: &Trace,
    scope: (&str, &str, &str, &str),
    reason: Reason,
) -> laravel::Result<Installation> {
    member.authorize(Ability::Install)?;
    let expected = reason.expected_artifact.clone();
    let reason = require_reason(&reason)?;
    let target = installations::target(member, scope, Reach::AlsoTenantMade).await?;

    db::transaction(async |_| {
        let environment = contracts::lock_environment(&target.environment).await?;
        let mut installation = installations::find(&target).await?.or_missing("installation")?;
        require_unmoved(&installation, expected.as_deref()).await?;
        match installation.turned_off_by {
            None => return Ok(installation),
            Some(TurnedOffBy::Tenant) => {
                return Err(Refusal::plain(
                    "turned_off_by_tenant",
                    format!(
                        "{} turned \u{201c}{}\u{201d} off for their team in Studio, so they turn it on again there. You can keep it off: turn it off yourself, and only you can turn it on again.",
                        target.tenant.name.as_deref().unwrap_or(&target.tenant.external_id),
                        studio_base::feature_label(&target.feature)
                    ),
                ));
            }
            Some(TurnedOffBy::Provider) => {}
        }
        Box::pin(require_can_turn_on(
            &environment,
            &target.feature,
            &installation,
            region_occupancy::Reader::Provider,
        ))
        .await?;
        let before = turn_on(&environment, &mut installation, "installation.enabled").await?;
        installations::record(
            &Recorder::of(member),
            trace,
            &target,
            &installation,
            "installation.enabled",
            Some(before),
            Some(reason.clone()),
        )
        .await?;
        Ok(installation)
    })
    .await
}
