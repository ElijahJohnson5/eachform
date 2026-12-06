//! The state Studio shows for a publication request (ADR-0020): awaiting approval, deploying,
//! active, or a failure with what to do. Active means a runtime acknowledged a generation, carried
//! out after the decision, that runs the bound artifact for this tenant; an approval alone is
//! never shown as active. For a revision with guards (ADR-0026), active also needs the app's
//! coordinated guard rollout (ADR-0021) to enforce exactly this artifact at that generation or
//! later, as the host last reported it; until then it is deploying, or blocked when the host
//! reported a refused activation or a suspension. While it awaits approval, `evidence` explains
//! whether the provider's behavioural tests admit it.

use serde::Serialize;
use serde_json::Value;

use crate::actions::guard_rollouts::{self, Rollout};
use crate::actions::{guard_evidence, installation_history, policy_decisions, snapshots};
use crate::models::{
    Artifact, DecisionOutcome, Environment, Feature, Installation, PublicationDecision, PublicationKind,
    PublicationRequest, PublicationState, RuntimeInstance, RuntimeState,
};
use crate::support::errors::OrNotFound;

#[derive(Debug, Serialize, Clone, Copy, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum StudioState {
    AwaitingApproval,
    Deploying,
    /// The runtime runs it, but the app's guard rollout was refused or suspended.
    Blocked,
    Active,
    /// A later change replaced it before or after it became active.
    Replaced,
    Refused,
    Stale,
    Failed,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PublicationView {
    pub id: laravel::str::Uuid,
    pub kind: PublicationKind,
    pub state: StudioState,
    pub feature: Value,
    pub version: Value,
    pub artifact_digest: Value,
    pub binding_digest: String,
    pub requested_at: laravel::time::Timestamp,
    pub decided_at: Option<laravel::time::Timestamp>,
    /// Why it was refused or went stale, or what the runtime reported.
    pub reason: Option<String>,
    /// What the tenant can do about a failure.
    pub next_step: Option<&'static str>,
    pub observed_generation: Option<i64>,
    /// For a revision with guards awaiting approval: whether provider evidence admits it.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub evidence: Option<Value>,
    /// For a revision with guards: the app's latest guard rollout report per hook.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub guards: Option<Vec<Value>>,
    /// The latest decision on it (ADR-0027): `permit`, `review` or `deny`, who decided, the
    /// matching rules and, for a review, the plain-language reasons.
    pub decision: Option<Value>,
}

pub async fn view(request: &PublicationRequest) -> laravel::Result<PublicationView> {
    let Status {
        state,
        reason,
        generation,
        guards,
    } = state_of(request).await?;
    let evidence = if state == StudioState::AwaitingApproval {
        let artifact = Artifact::find(request.artifact_id).await?.or_not_found()?;
        guard_evidence::status(&artifact, Some(request.environment_id)).await?
    } else {
        None
    };
    let evidence_blocks = evidence
        .as_ref()
        .is_some_and(|evidence| !matches!(evidence["state"].as_str(), Some("passed" | "approved")));
    let next_step = match state {
        StudioState::Refused => Some(
            "Your provider refused this publication. Your current revision keeps running; contact them or request another revision.",
        ),
        StudioState::Stale => Some("Review the revision again and request it again."),
        StudioState::Failed => Some(
            "Your current revision keeps running. Ask your FieldOps provider to check the runtime, then request again.",
        ),
        StudioState::Blocked => Some(
            "Your provider's app has not switched this revision's guard on. Ask your FieldOps provider to finish the guard rollout.",
        ),
        StudioState::AwaitingApproval if evidence_blocks => {
            Some("Your provider runs its own tests on this revision before approving it; they have not passed yet.")
        }
        _ => None,
    };
    let decision = policy_decisions::latest_for_request(request.id).await?;
    // While it waits, the policy's reasons say what the provider reviews.
    let waiting_reason = (state == StudioState::AwaitingApproval)
        .then(|| decision.as_ref().map(review_reason))
        .flatten()
        .flatten();
    Ok(PublicationView {
        id: request.id,
        kind: request.kind,
        state,
        feature: request.binding["feature"].clone(),
        version: request.binding["version"].clone(),
        artifact_digest: request.binding["artifact"].clone(),
        binding_digest: request.binding_digest.clone(),
        requested_at: request.created_at,
        decided_at: request.decided_at,
        reason: reason.or_else(|| request.decision_reason.clone()).or(waiting_reason),
        next_step,
        observed_generation: generation,
        evidence,
        guards,
        decision: decision.as_ref().map(policy_decisions::summary_view),
    })
}

/// "Waiting for review. …" from a review decision's reasons (Studio's own sentence names the
/// host; the reasons never name the provider).
fn review_reason(decision: &PublicationDecision) -> Option<String> {
    if decision.outcome != DecisionOutcome::Review {
        return None;
    }
    let reasons = decision.evaluation["reasons"].as_array()?;
    let messages: Vec<&str> = reasons.iter().filter_map(|reason| reason["message"].as_str()).collect();
    (!messages.is_empty()).then(|| format!("Waiting for review. {}", messages.join(" ")))
}

struct Status {
    state: StudioState,
    reason: Option<String>,
    generation: Option<i64>,
    guards: Option<Vec<Value>>,
}

impl Status {
    const fn of(state: StudioState, reason: Option<String>, generation: Option<i64>) -> Self {
        Self {
            state,
            reason,
            generation,
            guards: None,
        }
    }
}

async fn state_of(request: &PublicationRequest) -> laravel::Result<Status> {
    let decided_at = match (request.state, request.decided_at) {
        (PublicationState::AwaitingApproval, _) => return Ok(Status::of(StudioState::AwaitingApproval, None, None)),
        (PublicationState::Refused, _) => return Ok(Status::of(StudioState::Refused, None, None)),
        (PublicationState::Superseded | PublicationState::Stale, _) => {
            return Ok(Status::of(StudioState::Stale, None, None));
        }
        (PublicationState::Approved, Some(at)) => at,
        (PublicationState::Approved, None) => return Ok(Status::of(StudioState::Deploying, None, None)),
    };
    let installation = Installation::query()
        .filter(
            Installation::environment_id.eq(request.environment_id)
                & Installation::tenant_id.eq(request.tenant_id)
                & Installation::feature_id.eq(request.feature_id),
        )
        .first()
        .await?
        .or_not_found()?;
    let artifact = Artifact::find(request.artifact_id).await?.or_not_found()?;
    let replaced = installation.artifact_id != request.artifact_id
        || PublicationRequest::query()
            .filter(
                PublicationRequest::environment_id.eq(request.environment_id)
                    & PublicationRequest::tenant_id.eq(request.tenant_id)
                    & PublicationRequest::feature_id.eq(request.feature_id)
                    & PublicationRequest::state.eq(PublicationState::Approved)
                    & PublicationRequest::decided_at.gt(decided_at),
            )
            .count()
            .await?
            > 0;
    if replaced {
        return Ok(Status::of(
            StudioState::Replaced,
            None,
            installation.observed_generation,
        ));
    }
    // Turned off or on since (ADR-0043): the request did its part, and the switch's own status
    // (turning off, off, turning on) says what the team has now.
    if switched_since(&installation, decided_at).await? {
        return Ok(Status::of(StudioState::Active, None, installation.observed_generation));
    }
    let environment = Environment::find(request.environment_id).await?.or_not_found()?;
    let generations = snapshots::recent(&environment, 50).await?;
    let carried = snapshots::carried_by(&generations, decided_at);
    let observed = installation.observed_artifact_digest.as_deref() == Some(artifact.digest.as_str())
        && matches!((carried, installation.observed_generation), (Some(carried), Some(seen)) if seen >= carried);
    if observed && let Some(carried) = carried {
        if artifact.hooks().as_slice().is_empty() {
            return Ok(Status::of(StudioState::Active, None, installation.observed_generation));
        }
        let feature = Feature::find(request.feature_id).await?.or_not_found()?;
        let (rollout, reports) = guard_rollouts::rollout_of(
            &artifact,
            &feature.slug,
            request.environment_id,
            request.tenant_id,
            carried,
        )
        .await?;
        let (state, reason) = match rollout {
            Rollout::Complete => (StudioState::Active, None),
            Rollout::Pending(reason) => (StudioState::Deploying, Some(reason)),
            Rollout::Blocked(reason) => (StudioState::Blocked, Some(reason)),
        };
        return Ok(Status {
            state,
            reason,
            generation: installation.observed_generation,
            guards: Some(reports),
        });
    }
    let failing = RuntimeInstance::query()
        .filter(
            RuntimeInstance::environment_id.eq(request.environment_id)
                & RuntimeInstance::state.eq(RuntimeState::Error)
                & RuntimeInstance::last_seen_at.ge(decided_at),
        )
        .first()
        .await?;
    if let Some(instance) = failing {
        let code = instance
            .last_error
            .as_ref()
            .and_then(|error| error["code"].as_str())
            .unwrap_or("runtime_error")
            .to_owned();
        return Ok(Status::of(
            StudioState::Failed,
            Some(format!("The FieldOps runtime could not activate it ({code}).")),
            installation.observed_generation,
        ));
    }
    Ok(Status::of(
        StudioState::Deploying,
        None,
        installation.observed_generation,
    ))
}

async fn switched_since(installation: &Installation, decided_at: laravel::time::Timestamp) -> laravel::Result<bool> {
    let revisions = installation_history::revisions(installation.id).await?;
    Ok(revisions.windows(2).any(|pair| match pair {
        [before, after] => after.desired_state != before.desired_state && after.created_at > decided_at,
        _ => false,
    }))
}
