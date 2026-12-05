//! Publication requests (ADR-0020, ADR-0027): a Studio tenant admin asks for one offered revision
//! in the tenant's own scope, bound to exactly what they reviewed. Under the environment lock the
//! control plane re-derives the binding, derives the change facts and evaluates the current
//! publish policy, and records the decision:
//!
//! - **permit**: the system actor `policy:<digest>` does in the same transaction exactly what a
//!   provider approval does: sign the artifact if needed, install the bound grants, queue a new
//!   snapshot generation;
//! - **review**: the request waits for a provider (`publication_approvals`);
//! - **deny**: refused with the reasons; no request is queued.
//!
//! "Live" still needs the runtime's acknowledgment (`publication_status`).

use eachform_protocol::Outcome;
use laravel::db;
use laravel::model::{create, update};
use laravel::str::Uuid;
use serde::Deserialize;
use serde_json::{Value, json};

use crate::actions::access::{Member, Trace};
use crate::actions::installations::{self, DesiredInstallation};
use crate::actions::policy_decisions::{self, Decider, Evaluation};
pub use crate::actions::publication_approvals::{Approval, Refusing, approve, refuse};
use crate::actions::publication_binding::{self, Subject};
use crate::actions::releases::{self, Approver};
use crate::actions::studio::Principal;
use crate::actions::studio_rollbacks::policy_actor;
use crate::actions::{audit, change_facts, contracts, guard_evidence};
use crate::models::{
    Ability, Artifact, DesiredState, Environment, ExternalTenant, HostApplication, Installation, PublicationKind,
    PublicationRequest, PublicationState, StudioOffer,
};
use crate::support::errors::{OrNotFound, Refusal};
use crate::support::{digest, json};

pub const MAX_BODY_BYTES: usize = 4096;

/// `POST /api/v1/studio/offers/{offer}/publication`: the binding the tenant reviewed.
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Ask {
    pub binding_digest: String,
}

pub fn tenant_actor(principal: &Principal) -> crate::actions::access::Actor {
    crate::actions::access::Actor {
        kind: "tenant_actor",
        id: digest::secret_hash(&format!("{}:{}", principal.tenant_id, principal.actor_id)),
    }
}

/// The tenant and environment of a Studio principal, locked against concurrent requests and
/// rechecked as Studio-enabled.
pub async fn lock_scope(principal: &Principal) -> laravel::Result<(Environment, ExternalTenant)> {
    let tenant_id = principal.tenant_id;
    let environment_id = principal.environment_id;
    let application_id = principal.application_id;
    db::query!(
        "SELECT tenant.id FROM external_tenants tenant
           JOIN environments environment ON environment.id = tenant.environment_id
          WHERE tenant.id = {tenant_id} AND environment.id = {environment_id}
            AND environment.application_id = {application_id} AND tenant.studio_enabled
          FOR UPDATE OF tenant"
    )
    .select_one()
    .await?
    .or_not_found()?;
    let environment = Environment::find(environment_id).await?.or_not_found()?;
    let tenant = ExternalTenant::find(tenant_id).await?.or_not_found()?;
    Ok((environment, tenant))
}

/// An offer of the principal's environment: a provider offer, or a Studio draft build of the
/// principal's own tenant (another environment's or tenant's id is not found).
pub async fn offer_in_scope(principal: &Principal, id: Uuid) -> laravel::Result<StudioOffer> {
    StudioOffer::query()
        .filter(
            StudioOffer::id.eq(id)
                & StudioOffer::environment_id.eq(principal.environment_id)
                & (StudioOffer::tenant_id.is_null() | StudioOffer::tenant_id.eq(principal.tenant_id)),
        )
        .first()
        .await?
        .or_not_found()
}

/// The refusal a denied publication answers with: the plain-language reasons, the supported
/// alternatives and the decision that recorded it.
pub fn policy_denied(evaluation: &Evaluation, decision: Option<Uuid>) -> laravel::Error {
    Refusal::with(
        "policy_denied",
        format!("This change cannot be published. {}", evaluation.summary()),
        json!({
            "decision": decision,
            "outcome": "deny",
            "reasons": evaluation.decision.reasons,
            "alternatives": evaluation.alternatives(),
            "rules": evaluation.decision.rules,
        }),
    )
}

/// The installation a request's binding asks for: exactly its artifact and grants.
pub fn desired_from(binding: &Value) -> laravel::Result<DesiredInstallation> {
    let grants = &binding["grants"];
    Ok(DesiredInstallation {
        artifact_digest: binding["artifact"].as_str().unwrap_or_default().to_owned(),
        grants: json::from_value(grants["permissions"].clone())?,
        collections: json::from_value(grants["collections"].clone())?,
        collection_operations: Some(json::from_value(grants["collectionOperations"].clone())?),
    })
}

/// Links the installation revision a request produced to the request.
pub async fn link_revision(installation: &Installation, request_id: Uuid) -> laravel::Result<()> {
    db::query!(
        "UPDATE installation_revisions SET publication_request_id = {request_id}
          WHERE id = (SELECT max(id) FROM installation_revisions WHERE installation_id = {installation.id})
            AND artifact_id = {installation.artifact_id}"
    )
    .update()
    .await?;
    Ok(())
}

enum Asked {
    Request(Box<PublicationRequest>),
    Denied(Box<Evaluation>, Uuid),
}

fn decision_subject<'a>(
    subject: &'a Subject,
    request_id: Option<Uuid>,
    binding_digest: Option<&'a str>,
) -> policy_decisions::Subject<'a> {
    policy_decisions::Subject {
        environment: &subject.environment,
        tenant: &subject.tenant,
        feature_id: subject.feature.id,
        artifact_id: subject.artifact.id,
        kind: PublicationKind::Publish,
        request_id,
        binding_digest,
    }
}

async fn evaluate(subject: &Subject) -> laravel::Result<Evaluation> {
    let facts = policy_decisions::facts_or_unavailable(change_facts::for_subject(subject).await)?;
    policy_decisions::evaluate(
        &subject.environment,
        &subject.tenant,
        subject.feature.id,
        &subject.artifact,
        facts,
    )
    .await
}

/// A request this tenant already made with this binding that the policy already decided
/// (a retried publish answers with it instead of deciding twice).
async fn retried(
    environment: &Environment,
    tenant: &ExternalTenant,
    offer: &StudioOffer,
    binding_digest: &str,
) -> laravel::Result<Option<PublicationRequest>> {
    PublicationRequest::query()
        .filter(
            PublicationRequest::environment_id.eq(environment.id)
                & PublicationRequest::tenant_id.eq(tenant.id)
                & PublicationRequest::feature_id.eq(offer.feature_id)
                & PublicationRequest::offer_id.eq(offer.id)
                & PublicationRequest::binding_digest.eq(binding_digest)
                & PublicationRequest::state.eq(PublicationState::Approved),
        )
        .first()
        .await
}

/// Decides the tenant's request for an offered revision, bound to what the tenant reviewed (see
/// the module docs). Asking again with the same binding returns the open or permitted request;
/// a different one replaces an open request. A denial is recorded and answered with
/// `policy_denied`.
pub async fn ask(
    principal: &Principal,
    trace: &Trace,
    offer_id: Uuid,
    ask: Ask,
) -> laravel::Result<PublicationRequest> {
    digest::require_digest(&ask.binding_digest)?;
    let asked = Box::pin(db::transaction(async |_| {
        let (environment, tenant) = lock_scope(principal).await?;
        let environment = contracts::lock_environment(&environment).await?;
        let offer = offer_in_scope(principal, offer_id).await?;
        if let Some(done) = retried(&environment, &tenant, &offer, &ask.binding_digest).await? {
            return Ok(Asked::Request(Box::new(done)));
        }
        let subject = publication_binding::subject(&environment, &tenant, offer).await?;
        let (binding, binding_digest) = match publication_binding::derive(&subject).await {
            Ok(derived) => derived,
            Err(error) => {
                // Storage the records cannot follow: say why in the policy's words when its
                // facts deny the change (schema.breaking), with the alternative it offers.
                let storage = error
                    .downcast_ref::<Refusal>()
                    .is_some_and(|refusal| refusal.code == "incompatible_storage");
                if storage {
                    let evaluation = evaluate(&subject).await?;
                    if evaluation.outcome() == Outcome::Deny {
                        let decision =
                            policy_decisions::record_denial(&decision_subject(&subject, None, None), &evaluation)
                                .await?;
                        return Ok(Asked::Denied(Box::new(evaluation), decision.id));
                    }
                }
                return Err(error);
            }
        };
        if let Some(installation) = &subject.installation
            && installation.artifact_id == subject.artifact.id
            && installation.desired_state == DesiredState::Enabled
        {
            return Err(Refusal::plain(
                "already_active",
                "This revision is already published for your organization.",
            ));
        }
        publication_binding::blockers(&subject).await?;
        if binding_digest != ask.binding_digest {
            return Err(Refusal::with(
                "stale_revision",
                "What you reviewed has changed since. Review the revision again before you request it.",
                json!({ "bindingDigest": binding_digest }),
            ));
        }

        let waiting = PublicationRequest::query()
            .filter(
                PublicationRequest::environment_id.eq(environment.id)
                    & PublicationRequest::tenant_id.eq(tenant.id)
                    & PublicationRequest::feature_id.eq(subject.feature.id)
                    & PublicationRequest::state.eq(PublicationState::AwaitingApproval),
            )
            .first()
            .await?;
        if let Some(waiting) = &waiting
            && waiting.binding_digest == binding_digest
        {
            return Ok(Asked::Request(Box::new(waiting.clone())));
        }

        let evaluation = evaluate(&subject).await?;
        let outcome = evaluation.outcome();
        if outcome == Outcome::Deny {
            let decision =
                policy_decisions::record_denial(&decision_subject(&subject, None, Some(&binding_digest)), &evaluation)
                    .await?;
            return Ok(Asked::Denied(Box::new(evaluation), decision.id));
        }
        if let Some(mut waiting) = waiting {
            update!(waiting {
                state: PublicationState::Superseded,
                decided_at: Some(laravel::now().timestamp()),
                decision_reason: Some("Replaced by a newer request.".to_owned()),
            })
            .await?;
        }
        let permitted = outcome == Outcome::Permit;
        let now = laravel::now().timestamp();
        let request = create!(PublicationRequest {
            id: laravel::str::uuid7(),
            environment_id: environment.id,
            tenant_id: tenant.id,
            feature_id: subject.feature.id,
            kind: PublicationKind::Publish,
            offer_id: Some(subject.offer.id),
            artifact_id: subject.artifact.id,
            base_artifact_id: subject.installation.as_ref().map(|i| i.artifact_id),
            binding: binding.clone(),
            binding_digest: binding_digest.as_str(),
            state: if permitted {
                PublicationState::Approved
            } else {
                PublicationState::AwaitingApproval
            },
            tenant_actor_id: principal.actor_id.as_str(),
            decided_at: permitted.then_some(now),
            decision_reason: permitted.then(|| "Published under your provider's publish policy.".to_owned()),
        })
        .await?;
        policy_decisions::record(
            &decision_subject(&subject, Some(request.id), Some(&binding_digest)),
            &evaluation,
            Decider::Policy,
            outcome,
            None,
        )
        .await?;
        audit::record(
            &tenant_actor(principal),
            trace,
            audit::Change {
                action: "publication.requested",
                subject_type: "publication_request",
                subject_id: request.id.to_string(),
                organization_id: Some(principal.organization_id),
                application_id: Some(principal.application_id),
                environment_id: Some(environment.id),
                current: Some(json!({
                    "bindingDigest": binding_digest,
                    "binding": binding,
                    "decision": outcome.as_str(),
                    "rules": evaluation.decision.rules,
                })),
                ..Default::default()
            },
        )
        .await?;
        if permitted {
            publish_permitted(principal, trace, &subject, &request, &evaluation).await?;
        }
        Ok(Asked::Request(Box::new(request)))
    }))
    .await?;
    match asked {
        Asked::Request(request) => Ok(*request),
        Asked::Denied(evaluation, decision) => Err(policy_denied(&evaluation, Some(decision))),
    }
}

/// What a provider approval does, for the policy's system actor: sign if needed, install exactly
/// the bound grants, link the revision, audit with the rule ids. Never for a guard-bearing
/// artifact (the evaluator's floor, and `releases::sign` refuses it for the policy as well).
async fn publish_permitted(
    principal: &Principal,
    trace: &Trace,
    subject: &Subject,
    request: &PublicationRequest,
    evaluation: &Evaluation,
) -> laravel::Result<()> {
    policy_decisions::require_unguarded(evaluation)?;
    let actor = policy_actor(evaluation);
    releases::sign(
        &Approver::Policy {
            actor: actor.clone(),
            organization_id: principal.organization_id,
        },
        trace,
        &subject.artifact,
        Some(subject.environment.id),
        subject.run.id,
        &[],
    )
    .await?;
    let reason = format!("Studio publication request {} (publish policy)", request.id);
    let installation = installations::put_as(
        &actor,
        trace,
        (&subject.environment, &subject.tenant, &subject.feature),
        desired_from(&request.binding)?,
        Some(&reason),
    )
    .await?;
    link_revision(&installation, request.id).await?;
    audit::record(
        &actor,
        trace,
        audit::Change {
            action: "publication.approved",
            subject_type: "publication_request",
            subject_id: request.id.to_string(),
            organization_id: Some(principal.organization_id),
            application_id: Some(principal.application_id),
            environment_id: Some(subject.environment.id),
            current: Some(json!({
                "bindingDigest": request.binding_digest,
                "state": request.state,
                "policy": evaluation.policy.digest,
                "rules": evaluation.decision.rules,
            })),
            reason: Some("Permitted by the publish policy.".to_owned()),
            ..Default::default()
        },
    )
    .await?;
    Ok(())
}

/// A request of one of the member's applications in `environment`; 404 otherwise.
pub async fn find(
    member: &Member,
    app: &str,
    environment: &str,
    id: Uuid,
) -> laravel::Result<(HostApplication, Environment, PublicationRequest)> {
    member.authorize(Ability::View)?;
    let (application, environment) = member.environment(app, environment).await?;
    let request = PublicationRequest::query()
        .filter(PublicationRequest::id.eq(id) & PublicationRequest::environment_id.eq(environment.id))
        .first()
        .await?
        .or_missing("publication request")?;
    Ok((application, environment, request))
}

/// An environment's requests, newest first.
pub async fn list(member: &Member, app: &str, environment: &str) -> laravel::Result<Vec<PublicationRequest>> {
    member.authorize(Ability::View)?;
    let (_, environment) = member.environment(app, environment).await?;
    PublicationRequest::query()
        .filter(PublicationRequest::environment_id.eq(environment.id))
        .order_by(PublicationRequest::created_at.desc())
        .limit(100)
        .get()
        .await
}

/// An environment's requests waiting for a provider review, oldest first.
pub async fn waiting(member: &Member, app: &str, environment: &str) -> laravel::Result<Vec<PublicationRequest>> {
    member.authorize(Ability::View)?;
    let (_, environment) = member.environment(app, environment).await?;
    PublicationRequest::query()
        .filter(
            PublicationRequest::environment_id.eq(environment.id)
                & PublicationRequest::state.eq(PublicationState::AwaitingApproval),
        )
        .order_by(PublicationRequest::created_at.asc())
        .limit(100)
        .get()
        .await
}

/// What the provider sees of a request, with the latest decision on it (the policy's reasons
/// for a review).
pub async fn view(request: &PublicationRequest) -> laravel::Result<Value> {
    let tenant = ExternalTenant::find(request.tenant_id).await?.or_not_found()?;
    let evidence = if request.state == PublicationState::AwaitingApproval {
        let artifact = Artifact::find(request.artifact_id).await?.or_not_found()?;
        guard_evidence::status(&artifact, Some(request.environment_id)).await?
    } else {
        None
    };
    let decision = policy_decisions::latest_for_request(request.id)
        .await?
        .map(|decision| policy_decisions::summary_view(&decision));
    Ok(json!({
        "id": request.id,
        "kind": request.kind,
        "state": request.state,
        "tenant": tenant.external_id,
        "feature": request.binding["feature"],
        "version": request.binding["version"],
        "artifactDigest": request.binding["artifact"],
        "bindingDigest": request.binding_digest,
        "origin": if request.binding["origin"].is_object() { "studio_draft" } else { "offer" },
        "binding": request.binding,
        "requestedAt": request.created_at,
        "decidedAt": request.decided_at,
        "reason": request.decision_reason,
        "evidence": evidence,
        "decision": decision,
    }))
}
