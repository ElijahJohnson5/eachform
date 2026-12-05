//! The host's reports of its coordinated guard rollouts (ADR-0021, ADR-0026). The rollout itself
//! stays host-side: management never holds the runtime key and cannot verify readiness, so it
//! only records what the host reports (stage, activate, a refusal, a suspension), itself through
//! its environment's broker or by its operator, and uses the latest report to decide whether a
//! guard-bearing publication is active yet.

use laravel::model::create;
use laravel::str::Uuid;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

use crate::actions::access::{Actor, Member, Trace};
use crate::actions::audit;
use crate::models::{
    Ability, Artifact, Credential, CredentialKind, Environment, ExternalTenant, Feature, GuardRollout, HostApplication,
    RolloutState, Scope,
};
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
    /// The reporter's id for this report (required from a host): a replay records nothing new.
    #[serde(default)]
    pub report_id: Option<String>,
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
        "reportId": rollout.report_id,
        "reportedBy": if rollout.credential_id.is_some() { "host" } else { "operator" },
        "reportedAt": rollout.created_at,
    })
}

/// Who reports: the provider's operator (a member with the Install ability) or the host itself
/// through its environment's Studio broker with `guard-rollouts:report` (ADR-0021 amendment).
#[derive(Clone, Copy, Debug)]
pub enum Reporter<'a> {
    Member(&'a Member),
    Host(&'a Credential),
}

/// Who a report is recorded as, and where.
struct Recorded {
    actor: Actor,
    reported_by: Option<i64>,
    credential_id: Option<Uuid>,
    application: HostApplication,
    environment: Environment,
}

/// Records a report. A host's report must carry a `reportId`; a report id seen before in the
/// environment records nothing new and answers the earlier report (`false`), or 409 when the
/// body differs.
pub async fn report(
    reporter: Reporter<'_>,
    trace: &Trace,
    app: &str,
    environment: &str,
    report: RolloutReport,
) -> laravel::Result<(ExternalTenant, GuardRollout, bool)> {
    let recorded = recorded_as(reporter, app, environment).await?;
    if matches!(reporter, Reporter::Host(_)) && report.report_id.is_none() {
        return Err(RegistryError::invalid("A host's report needs a reportId."));
    }
    let environment = &recorded.environment;
    let tenant = ExternalTenant::query()
        .filter(
            ExternalTenant::environment_id.eq(environment.id) & ExternalTenant::external_id.eq(report.tenant.as_str()),
        )
        .first()
        .await?
        .or_missing("tenant")?;
    let message = validate(&report)?;
    if let Some(id) = report.report_id.as_deref()
        && let Some(earlier) = by_report_id(environment.id, id).await?
    {
        return same_report(tenant, earlier, &report, message.as_deref());
    }
    let created = create!(GuardRollout {
        environment_id: environment.id,
        tenant_id: tenant.id,
        hook: report.hook.as_str(),
        state: report.state,
        generation: report.generation,
        guards: json!(report.guards),
        message: message.clone(),
        reported_by: recorded.reported_by,
        report_id: report.report_id.clone(),
        credential_id: recorded.credential_id,
    })
    .await;
    let rollout = match (created, report.report_id.as_deref()) {
        (Ok(rollout), _) => rollout,
        // A concurrent request with the same report id won the unique index...
        (Err(error), Some(id)) => match by_report_id(environment.id, id).await? {
            Some(earlier) => return same_report(tenant, earlier, &report, message.as_deref()),
            None => return Err(error),
        },
        (Err(error), None) => return Err(error),
    };
    audit::record(
        &recorded.actor,
        trace,
        audit::Change {
            action: "guard_rollout.reported",
            subject_type: "guard_rollout",
            subject_id: rollout.id.to_string(),
            organization_id: Some(recorded.application.organization_id),
            application_id: Some(recorded.application.id),
            environment_id: Some(environment.id),
            current: Some(view(&tenant.external_id, &rollout)),
            ..Default::default()
        },
    )
    .await?;
    Ok((tenant, rollout, true))
}

async fn recorded_as(reporter: Reporter<'_>, app: &str, environment: &str) -> laravel::Result<Recorded> {
    match reporter {
        Reporter::Member(member) => {
            member.authorize(Ability::Install)?;
            let (application, environment) = member.environment(app, environment).await?;
            Ok(Recorded {
                actor: member.actor(),
                reported_by: Some(member.user_id),
                credential_id: None,
                application,
                environment,
            })
        }
        Reporter::Host(credential) => {
            let (application, environment) = host_environment(credential, app, environment).await?;
            Ok(Recorded {
                actor: Actor::credential(credential.id),
                reported_by: None,
                credential_id: Some(credential.id),
                application,
                environment,
            })
        }
    }
}

/// The broker's own environment, only when the path names it: another app or environment is
/// "no such app/environment", as for any lookup outside the caller's scope.
async fn host_environment(
    credential: &Credential,
    app: &str,
    environment: &str,
) -> laravel::Result<(HostApplication, Environment)> {
    if credential.kind != CredentialKind::StudioBroker || !credential.has_scope(Scope::GuardRolloutsReport) {
        return Err(RegistryError::Forbidden("The credential lacks the required scope.").into());
    }
    let own = Environment::find(credential.environment_id.or_missing("environment")?)
        .await?
        .or_missing("environment")?;
    let application = HostApplication::find(own.application_id).await?.or_missing("app")?;
    if Some(application.organization_id) != credential.organization_id || application.slug != app {
        return Err(RegistryError::Missing("app").into());
    }
    if own.name != environment {
        return Err(RegistryError::Missing("environment").into());
    }
    Ok((application, own))
}

fn validate(report: &RolloutReport) -> laravel::Result<Option<String>> {
    if report.hook.is_empty() || report.hook.len() > 64 || !report.hook.contains('.') {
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
    if report.report_id.as_deref().is_some_and(|id| !is_report_id(id)) {
        return Err(RegistryError::invalid(
            "reportId is 16 to 128 letters, digits, `.`, `_`, `:` or `-`.",
        ));
    }
    let message = report.message.as_deref().map(str::trim).filter(|m| !m.is_empty());
    if message.is_some_and(|m| m.chars().count() > MAX_MESSAGE || m.chars().any(char::is_control)) {
        return Err(RegistryError::invalid(
            "The message is plain text of at most 1000 characters.",
        ));
    }
    Ok(message.map(str::to_owned))
}

fn is_report_id(id: &str) -> bool {
    (16..=128).contains(&id.len()) && id.bytes().all(|b| b.is_ascii_alphanumeric() || b"._:-".contains(&b))
}

async fn by_report_id(environment_id: Uuid, id: &str) -> laravel::Result<Option<GuardRollout>> {
    GuardRollout::query()
        .filter(GuardRollout::environment_id.eq(environment_id) & GuardRollout::report_id.eq(id))
        .first()
        .await
}

/// A report id seen before: the same report again is answered with the earlier one.
fn same_report(
    tenant: ExternalTenant,
    earlier: GuardRollout,
    report: &RolloutReport,
    message: Option<&str>,
) -> laravel::Result<(ExternalTenant, GuardRollout, bool)> {
    let same = earlier.tenant_id == tenant.id
        && earlier.hook == report.hook
        && earlier.state == report.state
        && earlier.generation == report.generation
        && earlier.guards == json!(report.guards)
        && earlier.message.as_deref() == message;
    if !same {
        return Err(RegistryError::conflict("This reportId was used for another report."));
    }
    Ok((tenant, earlier, false))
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
