//! The host's reports of its coordinated guard rollouts (ADR-0021, ADR-0026). The rollout itself
//! stays host-side: management never holds the runtime key and cannot verify readiness, so it
//! only records what the provider's operator reports (stage, activate, a refusal, a suspension)
//! and uses the latest report to decide whether a guard-bearing publication is active yet.

use laravel::model::create;
use laravel::str::Uuid;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

use crate::actions::access::{Member, Trace};
use crate::actions::audit;
use crate::models::{Ability, Artifact, ExternalTenant, Feature, GuardRollout, RolloutState};
use crate::support::digest;
use crate::support::errors::{OrNotFound, RegistryError};

pub const MAX_BODY_BYTES: usize = 8 * 1024;
const MAX_GUARDS: usize = 16;
const MAX_MESSAGE: usize = 1000;
/// The largest generation a JSON number carries exactly.
const MAX_GENERATION: i64 = 9_007_199_254_740_991;

/// `POST …/environments/{env}/guard-rollouts`: one rollout state as the host reached it.
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RolloutReport {
    /// The tenant's external id.
    pub tenant: String,
    pub hook: String,
    pub state: RolloutState,
    pub generation: i64,
    /// The guard set the state is about (staged or enforced).
    #[serde(default)]
    pub guards: Vec<GuardRef>,
    /// Why activation was refused or the hook suspended.
    #[serde(default)]
    pub message: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct GuardRef {
    pub feature: String,
    pub artifact: String,
}

pub fn view(tenant: &str, rollout: &GuardRollout) -> Value {
    json!({
        "id": rollout.id,
        "tenant": tenant,
        "hook": rollout.hook,
        "state": rollout.state,
        "generation": rollout.generation,
        "guards": rollout.guards,
        "message": rollout.message,
        "reportedAt": rollout.created_at,
    })
}

/// Records a report from the provider's operator (publishers: the ability that installs).
pub async fn report(
    member: &Member,
    trace: &Trace,
    app: &str,
    environment: &str,
    report: RolloutReport,
) -> laravel::Result<(ExternalTenant, GuardRollout)> {
    member.authorize(Ability::Install)?;
    let (application, environment) = member.environment(app, environment).await?;
    let tenant = ExternalTenant::query()
        .filter(
            ExternalTenant::environment_id.eq(environment.id) & ExternalTenant::external_id.eq(report.tenant.as_str()),
        )
        .first()
        .await?
        .or_missing("tenant")?;
    if report.hook.is_empty() || report.hook.len() > 128 || !report.hook.contains('.') {
        return Err(RegistryError::invalid("Invalid hook."));
    }
    if !(0..=MAX_GENERATION).contains(&report.generation) {
        return Err(RegistryError::invalid(
            "The generation must be a non-negative safe integer.",
        ));
    }
    if report.guards.len() > MAX_GUARDS
        || report
            .guards
            .iter()
            .any(|guard| !Feature::is_valid_slug(&guard.feature) || !digest::is_digest(&guard.artifact))
    {
        return Err(RegistryError::invalid(
            "guards lists at most 16 { feature, artifact } pairs of a feature slug and an artifact digest.",
        ));
    }
    let message = report.message.as_deref().map(str::trim).filter(|m| !m.is_empty());
    if message.is_some_and(|m| m.chars().count() > MAX_MESSAGE || m.chars().any(char::is_control)) {
        return Err(RegistryError::invalid(
            "The message is plain text of at most 1000 characters.",
        ));
    }
    let rollout = create!(GuardRollout {
        environment_id: environment.id,
        tenant_id: tenant.id,
        hook: report.hook.as_str(),
        state: report.state,
        generation: report.generation,
        guards: json!(report.guards),
        message: message.map(str::to_owned),
        reported_by: Some(member.user_id),
    })
    .await?;
    audit::record(
        &member.actor(),
        trace,
        audit::Change {
            action: "guard_rollout.reported",
            subject_type: "guard_rollout",
            subject_id: rollout.id.to_string(),
            organization_id: Some(member.organization_id),
            application_id: Some(application.id),
            environment_id: Some(environment.id),
            current: Some(view(&tenant.external_id, &rollout)),
            ..Default::default()
        },
    )
    .await?;
    Ok((tenant, rollout))
}

/// The latest report for a tenant's hook.
pub async fn latest(environment_id: Uuid, tenant_id: Uuid, hook: &str) -> laravel::Result<Option<GuardRollout>> {
    GuardRollout::query()
        .filter(
            GuardRollout::environment_id.eq(environment_id)
                & GuardRollout::tenant_id.eq(tenant_id)
                & GuardRollout::hook.eq(hook),
        )
        .order_by(GuardRollout::id.desc())
        .first()
        .await
}

/// Where a guard-bearing artifact's rollout stands for a tenant, once a runtime runs it at
/// `generation` or later.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Rollout {
    /// Every guarded hook enforces this artifact at `generation` or later.
    Complete,
    /// Waiting for the host (nothing reported, staging, or an older or other guard set).
    Pending(String),
    /// Activation was refused or the hook is suspended.
    Blocked(String),
}

/// The rollout of `artifact`'s guards for `tenant_id`, needing `generation` or later.
pub async fn rollout_of(
    artifact: &Artifact,
    feature: &str,
    environment_id: Uuid,
    tenant_id: Uuid,
    generation: i64,
) -> laravel::Result<(Rollout, Vec<Value>)> {
    let wanted = GuardRef {
        feature: feature.to_owned(),
        artifact: artifact.digest.clone(),
    };
    let mut reports = Vec::new();
    let mut outcome = Rollout::Complete;
    for hook in artifact.hooks().as_slice() {
        let Some(report) = latest(environment_id, tenant_id, hook).await? else {
            if outcome == Rollout::Complete {
                outcome = Rollout::Pending(format!(
                    "Waiting for the app to switch on the {hook} guard at generation {generation} or later."
                ));
            }
            continue;
        };
        reports.push(json!({
            "hook": hook,
            "state": report.state,
            "generation": report.generation,
            "message": report.message,
        }));
        let guards: Vec<GuardRef> = serde_json::from_value(report.guards.clone()).unwrap_or_default();
        let carries = guards.contains(&wanted);
        let state = match report.state {
            RolloutState::Open if carries && report.generation >= generation => continue,
            RolloutState::Blocked | RolloutState::Suspended => Rollout::Blocked(format!(
                "The app's {hook} guard rollout is {}: {}",
                if report.state == RolloutState::Blocked {
                    "blocked"
                } else {
                    "suspended"
                },
                report.message.as_deref().unwrap_or("no reason given")
            )),
            RolloutState::Staging if carries && report.generation >= generation => Rollout::Pending(format!(
                "The app is staging this revision's {hook} guard for generation {}: it switches the guard on once every runtime has confirmed it.",
                report.generation
            )),
            RolloutState::Staging => Rollout::Pending(format!(
                "The app is staging another {hook} guard set (generation {}); this revision needs its own guard at generation {generation} or later.",
                report.generation
            )),
            RolloutState::Open if carries => Rollout::Pending(format!(
                "The app enforces this revision's {hook} guard from generation {}, before the generation {generation} that carries the revision; waiting for its next activation.",
                report.generation
            )),
            RolloutState::Open => Rollout::Pending(format!(
                "The app still enforces another {hook} guard set (generation {}); this revision needs its own guard at generation {generation} or later.",
                report.generation
            )),
        };
        outcome = match (&outcome, state) {
            (Rollout::Blocked(_), _) => outcome,
            (_, blocked @ Rollout::Blocked(_)) => blocked,
            (Rollout::Pending(_), _) => outcome,
            (_, pending) => pending,
        };
    }
    Ok((outcome, reports))
}
