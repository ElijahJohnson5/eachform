//! The state Studio shows for a publication request (ADR-0020): awaiting approval, deploying,
//! active, or a failure with what to do. Active means a runtime acknowledged a generation, carried
//! out after the decision, that runs the bound artifact for this tenant; an approval alone is
//! never shown as active.

use serde::Serialize;
use serde_json::Value;

use crate::actions::snapshots;
use crate::models::{
    Artifact, Environment, Installation, PublicationKind, PublicationRequest, PublicationState, RuntimeInstance,
    RuntimeState,
};
use crate::support::errors::OrNotFound;

#[derive(Debug, Serialize, Clone, Copy, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum StudioState {
    AwaitingApproval,
    Deploying,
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
}

pub async fn view(request: &PublicationRequest) -> laravel::Result<PublicationView> {
    let (state, reason, generation) = state_of(request).await?;
    let next_step = match state {
        StudioState::Refused => Some(
            "Your provider refused this publication. Your current revision keeps running; contact them or request another revision.",
        ),
        StudioState::Stale => Some("Review the revision again and request it again."),
        StudioState::Failed => Some(
            "Your current revision keeps running. Ask your FieldOps provider to check the runtime, then request again.",
        ),
        _ => None,
    };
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
        reason: reason.or_else(|| request.decision_reason.clone()),
        next_step,
        observed_generation: generation,
    })
}

async fn state_of(request: &PublicationRequest) -> laravel::Result<(StudioState, Option<String>, Option<i64>)> {
    let decided_at = match (request.state, request.decided_at) {
        (PublicationState::AwaitingApproval, _) => return Ok((StudioState::AwaitingApproval, None, None)),
        (PublicationState::Refused, _) => return Ok((StudioState::Refused, None, None)),
        (PublicationState::Superseded | PublicationState::Stale, _) => return Ok((StudioState::Stale, None, None)),
        (PublicationState::Approved, Some(at)) => at,
        (PublicationState::Approved, None) => return Ok((StudioState::Deploying, None, None)),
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
        return Ok((StudioState::Replaced, None, installation.observed_generation));
    }
    let environment = Environment::find(request.environment_id).await?.or_not_found()?;
    let generations = snapshots::recent(&environment, 50).await?;
    let carried = snapshots::carried_by(&generations, decided_at);
    let observed = installation.observed_artifact_digest.as_deref() == Some(artifact.digest.as_str())
        && matches!((carried, installation.observed_generation), (Some(carried), Some(seen)) if seen >= carried);
    if observed {
        return Ok((StudioState::Active, None, installation.observed_generation));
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
        return Ok((
            StudioState::Failed,
            Some(format!("The FieldOps runtime could not activate it ({code}).")),
            installation.observed_generation,
        ));
    }
    Ok((StudioState::Deploying, None, installation.observed_generation))
}
