//! A tenant admin turns one of the organization's own features off and on from Studio
//! (ADR-0043). Turning off removes only the organization's own additions, so it needs no review:
//! the installation keeps its revision, grants and records, leaves the next snapshot generation,
//! and stops holding any region or menu. Turning on again puts that same revision back without
//! review: it was approved or permitted when it went live, and nothing about it changed while it
//! was off. Every check that still applies runs again (see `installation_switches`). The tenant
//! turns on only what the tenant turned off; the provider's turn-off is a kill switch. A provider
//! feature is the provider's to turn off ("Hide for my team" is not built). Both are audited as
//! the tenant's actor and appear in the installation's history.

use laravel::db;
use laravel::model::update;
use serde::Deserialize;
use serde_json::{Value, json};

use crate::actions::access::Trace;
use crate::actions::installation_switches::{require_can_turn_on, turn_on};
use crate::actions::publication_requests::{lock_scope, tenant_actor};
use crate::actions::studio::Principal;
use crate::actions::{audit, contracts, installation_history, installations, snapshots, studio_base, studio_features};
use crate::models::{
    Artifact, DesiredState, Environment, ExternalTenant, Feature, Installation, InstallationRevision, TurnedOffBy,
};
use crate::support::digest;
use crate::support::errors::{OrNotFound, Refusal};

pub const MAX_BODY_BYTES: usize = 1024;

/// `POST /api/v1/studio/features/{feature}/turn-off` and `…/turn-on`.
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SwitchAsk {
    /// The revision the tenant saw installed.
    pub expected_artifact_digest: String,
}

/// Which way the switch goes.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Switch {
    Off,
    On,
}

/// Turns the tenant's own feature `slug` off or on again; answers `{ feature, state }`. Asking
/// for the state it is already in changes nothing.
pub async fn switch(
    principal: &Principal,
    trace: &Trace,
    slug: &str,
    ask: SwitchAsk,
    to: Switch,
) -> laravel::Result<Value> {
    digest::require_digest(&ask.expected_artifact_digest)?;
    let installation = Box::pin(db::transaction(async |_| {
        let (environment, tenant) = lock_scope(principal).await?;
        let feature = studio_features::in_scope(principal, slug).await?;
        let name = format!("\u{201c}{}\u{201d}", studio_base::feature_label(&feature));
        if feature.owner_tenant_id.is_none() {
            return Err(Refusal::plain(
                "provider_feature",
                format!(
                    "{name} comes from your provider, so only they can turn it off for your organization."
                ),
            ));
        }
        let environment = contracts::lock_environment(&environment).await?;
        let installation = Installation::query()
            .filter(
                Installation::environment_id.eq(environment.id)
                    & Installation::tenant_id.eq(tenant.id)
                    & Installation::feature_id.eq(feature.id),
            )
            .first()
            .await?
            .ok_or_else(|| {
                Refusal::plain(
                    "not_published",
                    format!("{name} isn\u{2019}t published for your organization yet, so there is nothing to turn off or on."),
                )
            })?;
        let current = Artifact::find(installation.artifact_id).await?.or_not_found()?;
        if current.digest != ask.expected_artifact_digest {
            return Err(Refusal::with(
                "stale_revision",
                "The installed revision changed since you looked. Reload and choose again.",
                json!({ "current": current.digest }),
            ));
        }
        let scope = Scope {
            principal,
            trace,
            environment: &environment,
            tenant: &tenant,
            feature: &feature,
        };
        match to {
            Switch::Off => turn_off(&scope, installation).await,
            Switch::On => turn_back_on(&scope, installation, &name).await,
        }
    }))
    .await?;
    Ok(json!({
        "feature": slug,
        "state": installation.desired_state,
        "turnedOffBy": installation.turned_off_by,
    }))
}

struct Scope<'a> {
    principal: &'a Principal,
    trace: &'a Trace,
    environment: &'a Environment,
    tenant: &'a ExternalTenant,
    feature: &'a Feature,
}

async fn turn_off(scope: &Scope<'_>, mut installation: Installation) -> laravel::Result<Installation> {
    if installation.desired_state == DesiredState::Disabled {
        return Ok(installation);
    }
    let before = installations::summary(&installation).await?;
    update!(installation {
        desired_state: DesiredState::Disabled,
        turned_off_by: Some(TurnedOffBy::Tenant),
        turned_off_at: Some(laravel::now().timestamp()),
        turned_off_actor: Some(tenant_actor(scope.principal).id),
    })
    .await?;
    // A request waiting for review would put the feature back on when approved: it goes stale.
    let now = laravel::now().timestamp();
    db::query!(
        "UPDATE publication_requests
            SET state = 'stale', decided_at = {now}, updated_at = {now},
                decision_reason = 'The organization turned the feature off.'
          WHERE environment_id = {scope.environment.id} AND tenant_id = {scope.tenant.id}
            AND feature_id = {scope.feature.id} AND state = 'awaiting_approval'"
    )
    .update()
    .await?;
    record(scope, &installation, "studio.turned_off", before, Value::Null).await?;
    snapshots::enqueue(scope.environment, "studio.turned_off").await?;
    Ok(installation)
}

async fn turn_back_on(scope: &Scope<'_>, mut installation: Installation, name: &str) -> laravel::Result<Installation> {
    match installation.turned_off_by {
        None => return Ok(installation),
        Some(TurnedOffBy::Provider) => {
            return Err(Refusal::plain(
                "turned_off_by_provider",
                format!(
                    "Your provider turned {name} off for your organization, so only they can turn it on again. Your records are kept."
                ),
            ));
        }
        Some(TurnedOffBy::Tenant) => {}
    }
    let artifact = Box::pin(require_can_turn_on(
        scope.environment,
        scope.feature,
        &installation,
        crate::actions::region_occupancy::Reader::Tenant,
    ))
    .await?;
    let evidence = prior_approval(&installation, &artifact).await?;
    let before = turn_on(scope.environment, &mut installation, "studio.turned_on").await?;
    record(scope, &installation, "studio.turned_on", before, evidence).await?;
    Ok(installation)
}

/// What turning on relies on from before: the revision's approval and the request that put it
/// live. Evidence only: every check that still applies ran again.
async fn prior_approval(installation: &Installation, artifact: &Artifact) -> laravel::Result<Value> {
    let revisions = installation_history::revisions(installation.id).await?;
    let switches = [
        "studio.turned_off",
        "studio.turned_on",
        "installation.disabled",
        "installation.enabled",
    ];
    let installed: Option<&InstallationRevision> = revisions
        .iter()
        .rev()
        .find(|revision| revision.artifact_id == artifact.id && !switches.contains(&revision.cause.as_str()));
    Ok(json!({
        "artifact": artifact.digest,
        "approvedAt": artifact.approved_at,
        "approvedBy": artifact.approved_by,
        "installedAt": installed.map(|revision| revision.created_at),
        "publicationRequest": installed.and_then(|revision| revision.publication_request_id),
    }))
}

/// The history row and the audit event (`installation.disabled` or `installation.enabled`, as
/// the tenant's actor).
async fn record(
    scope: &Scope<'_>,
    installation: &Installation,
    cause: &str,
    before: Value,
    evidence: Value,
) -> laravel::Result<()> {
    installation_history::append(installation, cause, None).await?;
    let mut current = installations::summary(installation).await?;
    current["tenant"] = json!(scope.tenant.external_id);
    current["feature"] = json!(scope.feature.slug);
    current["turnedOffBy"] = json!(installation.turned_off_by);
    if !evidence.is_null() {
        current["priorApproval"] = evidence;
    }
    let (action, reason) = match installation.desired_state {
        DesiredState::Disabled => ("installation.disabled", "Turned off for their team in Studio"),
        DesiredState::Enabled => ("installation.enabled", "Turned on again in Studio"),
    };
    audit::record(
        &tenant_actor(scope.principal),
        scope.trace,
        audit::Change {
            action,
            subject_type: "installation",
            subject_id: installation.id.to_string(),
            organization_id: Some(scope.principal.organization_id),
            application_id: Some(scope.principal.application_id),
            environment_id: Some(scope.environment.id),
            previous: Some(before),
            current: Some(current),
            reason: Some(reason.to_owned()),
        },
    )
    .await?;
    Ok(())
}
