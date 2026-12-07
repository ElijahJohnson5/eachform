//! A provider's decision on a request the publish policy sent to review (ADR-0020, ADR-0027).
//! An approval names exactly the artifact and binding the publisher reviewed (quoted, or
//! resolved from the request by id); under the environment lock the control plane re-derives
//! the binding and re-evaluates the current policy over fresh change facts: anything bound that
//! changed makes the approval stale, and a change the current policy denies cannot be approved.
//! It then does what it always did: sign if needed, install exactly the bound grants (or restore
//! the earlier revision), queue a new snapshot generation. Every decision is recorded.

use eachform_protocol::Outcome;
use laravel::db;
use laravel::model::update;
use laravel::str::Uuid;
use serde::Deserialize;
use serde_json::json;

use crate::actions::access::{Member, Trace};
use crate::actions::policy_decisions::{self, Decider, Evaluation};
use crate::actions::publication_binding::{self, Subject};
use crate::actions::publication_requests::{desired_from, find, link_revision, policy_denied};
use crate::actions::studio_rollbacks::{self, Executor};
use crate::actions::{audit, change_facts, contracts, installations, releases};
use crate::eachform::guards::{self, Guarded};
use crate::models::{
    Ability, Artifact, Environment, ExternalTenant, Feature, HostApplication, PublicationKind, PublicationRequest,
    PublicationState, StudioOffer,
};
use crate::support::digest;
use crate::support::errors::{OrNotFound, Refusal, RegistryError};

const MAX_REASON: usize = 1000;

/// `POST …/publication-requests/{id}/approve`: what the publisher saw.
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Approval {
    pub artifact_digest: String,
    pub binding_digest: String,
    /// The provider evidence the publisher reviewed (ADR-0026), by digest.
    #[serde(default)]
    pub evidence: Vec<String>,
}

/// `POST …/reviews/{id}/approve`: by request id. The server resolves the binding and artifact
/// the request stores (what the review shows); a client may still pin either to refuse an
/// approval of anything else.
#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ReviewApproval {
    #[serde(default)]
    pub artifact_digest: Option<String>,
    #[serde(default)]
    pub binding_digest: Option<String>,
    #[serde(default)]
    pub evidence: Vec<String>,
}

/// `POST …/publication-requests/{id}/refuse` and `…/reviews/{id}/refuse`.
#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Refusing {
    pub reason: String,
}

/// Approves a request by id with the binding it stores, unless `pin` names another.
pub async fn approve_by_id(
    member: &Member,
    trace: &Trace,
    app: &str,
    environment: &str,
    id: Uuid,
    pin: ReviewApproval,
) -> laravel::Result<PublicationRequest> {
    let (_, _, request) = find(member, app, environment, id).await?;
    let approval = Approval {
        artifact_digest: pin
            .artifact_digest
            .unwrap_or_else(|| request.binding["artifact"].as_str().unwrap_or_default().to_owned()),
        binding_digest: pin.binding_digest.unwrap_or_else(|| request.binding_digest.clone()),
        evidence: pin.evidence,
    };
    approve(member, trace, app, environment, id, approval).await
}

/// Approves a waiting request: the quoted artifact and binding digests must be the request's,
/// the binding derived now must equal the bound one, and the current policy must not deny the
/// change. Signs the artifact (if it is not yet) and installs it for the request's tenant with
/// exactly the bound grants, or restores the earlier revision of a rollback request.
pub async fn approve(
    member: &Member,
    trace: &Trace,
    app: &str,
    environment_name: &str,
    id: Uuid,
    approval: Approval,
) -> laravel::Result<PublicationRequest> {
    // Boxed: the decision is a deep future, and callers (the Console handlers) await it inline.
    Box::pin(approve_boxed(member, trace, app, environment_name, id, approval)).await
}

async fn approve_boxed(
    member: &Member,
    trace: &Trace,
    app: &str,
    environment_name: &str,
    id: Uuid,
    approval: Approval,
) -> laravel::Result<PublicationRequest> {
    member.authorize(Ability::Approve)?;
    member.authorize(Ability::Install)?;
    digest::require_digest(&approval.artifact_digest)?;
    digest::require_digest(&approval.binding_digest)?;
    let (application, environment, request) = find(member, app, environment_name, id).await?;
    if request.state == PublicationState::Approved && request.binding_digest == approval.binding_digest {
        return Ok(request);
    }
    require_waiting(&request)?;
    if request.binding_digest != approval.binding_digest
        || request.binding["artifact"] != json!(approval.artifact_digest)
    {
        return Err(Refusal::plain(
            "binding_mismatch",
            "The digests do not match this request. Approve exactly the artifact and binding it names.",
        ));
    }
    if request.kind == PublicationKind::Rollback {
        let tenant = ExternalTenant::find(request.tenant_id).await?.or_not_found()?;
        fresh_restore(&environment, &tenant, &request).await?;
    } else {
        let subject = current_subject(&environment, &request).await?;
        Box::pin(fresh(&request, &subject)).await?;
        Box::pin(releases::approve(
            member,
            trace,
            subject.run.id,
            &approval.artifact_digest,
            &approval.evidence,
        ))
        .await?;
    }

    Box::pin(db::transaction(async |_| {
        let environment = contracts::lock_environment(&environment).await?;
        let request_id = request.id;
        db::query!("SELECT id FROM publication_requests WHERE id = {request_id} FOR UPDATE")
            .select_one()
            .await?;
        let mut request = PublicationRequest::find(request_id).await?.or_not_found()?;
        require_waiting(&request)?;
        let tenant = ExternalTenant::find(request.tenant_id).await?.or_not_found()?;
        let review = policy_decisions::policy_decision_for_request(request.id).await?;
        if request.kind == PublicationKind::Publish {
            // D4: a guard may refuse an approval, never a rollback (a recovery path).
            guards::check(
                member,
                approval_guard(trace, &application, &environment, &tenant, &request),
            )
            .await?;
        }
        let evaluation = match request.kind {
            PublicationKind::Publish => {
                Box::pin(install_publish(member, trace, &environment, &tenant, &request)).await?
            }
            PublicationKind::Rollback => {
                let executor = Executor {
                    actor: &member.actor(),
                    organization_id: member.organization_id,
                    application_id: application.id,
                };
                Box::pin(install_restore(&executor, trace, &environment, &tenant, &request)).await?
            }
        };
        update!(request {
            state: PublicationState::Approved,
            decided_by: Some(member.user_id),
            decided_at: Some(laravel::now().timestamp()),
        })
        .await?;
        record_decision(
            member,
            &environment,
            &tenant,
            &request,
            &evaluation,
            Outcome::Permit,
            json!({ "review": review.map(|decision| decision.id), "evidence": approval.evidence }),
        )
        .await?;
        record(member, trace, &request, "publication.approved", None).await?;
        Ok(request)
    }))
    .await
}

/// The Console's `publication.approve` hook input: what the reviewer is about to approve.
fn approval_guard<'a>(
    trace: &'a Trace,
    application: &HostApplication,
    environment: &Environment,
    tenant: &ExternalTenant,
    request: &PublicationRequest,
) -> Guarded<'a> {
    Guarded {
        hook: guards::APPROVE,
        input: json!({
            "app": application.slug,
            "environment": environment.name,
            "review": request.id.to_string(),
            "tenant": tenant.external_id,
            "feature": request.binding["feature"],
            "version": request.binding["version"],
        }),
        subject: format!("publication_request/{}", request.id),
        trace,
    }
}

/// Installs an approved publish request: fresh binding, the current policy does not deny it,
/// exactly the bound grants.
async fn install_publish(
    member: &Member,
    trace: &Trace,
    environment: &Environment,
    tenant: &ExternalTenant,
    request: &PublicationRequest,
) -> laravel::Result<Evaluation> {
    let subject = current_subject(environment, request).await?;
    Box::pin(fresh(request, &subject)).await?;
    let facts = policy_decisions::facts_or_unavailable(Box::pin(change_facts::for_subject(&subject)).await)?;
    let evaluation = Box::pin(policy_decisions::evaluate(
        environment,
        tenant,
        subject.feature.id,
        &subject.artifact,
        facts,
    ))
    .await?;
    if evaluation.outcome() == Outcome::Deny {
        return Err(policy_denied(&evaluation, None));
    }
    let reason = format!("Studio publication request {}", request.id);
    let installation = Box::pin(installations::put_as(
        &member.actor(),
        trace,
        (environment, tenant, &subject.feature),
        desired_from(&request.binding)?,
        Some(&reason),
    ))
    .await?;
    link_revision(&installation, request.id).await?;
    Ok(evaluation)
}

/// Carries out an approved restore request: the restore checked again, the current policy does
/// not deny it.
async fn install_restore(
    executor: &Executor<'_>,
    trace: &Trace,
    environment: &Environment,
    tenant: &ExternalTenant,
    request: &PublicationRequest,
) -> laravel::Result<Evaluation> {
    let restore = Box::pin(fresh_restore(environment, tenant, request)).await?;
    let evaluation = Box::pin(studio_rollbacks::evaluate(environment, tenant, &restore)).await?;
    if evaluation.outcome() == Outcome::Deny {
        return Err(policy_denied(&evaluation, None));
    }
    Box::pin(studio_rollbacks::apply(environment, restore, request, executor, trace)).await?;
    Ok(evaluation)
}

/// Refuses a waiting request with a reason the tenant sees.
pub async fn refuse(
    member: &Member,
    trace: &Trace,
    app: &str,
    environment: &str,
    id: Uuid,
    refusing: Refusing,
) -> laravel::Result<PublicationRequest> {
    member.authorize(Ability::Approve)?;
    let reason = refusing.reason.trim().to_owned();
    if reason.is_empty() || reason.len() > MAX_REASON {
        return Err(RegistryError::invalid(format!(
            "A reason of 1 to {MAX_REASON} characters is required."
        )));
    }
    let (_, environment, request) = find(member, app, environment, id).await?;
    db::transaction(async |_| {
        let request_id = request.id;
        db::query!("SELECT id FROM publication_requests WHERE id = {request_id} FOR UPDATE")
            .select_one()
            .await?;
        let mut request = PublicationRequest::find(request_id).await?.or_not_found()?;
        require_waiting(&request)?;
        update!(request {
            state: PublicationState::Refused,
            decided_by: Some(member.user_id),
            decided_at: Some(laravel::now().timestamp()),
            decision_reason: Some(reason.clone()),
        })
        .await?;
        let tenant = ExternalTenant::find(request.tenant_id).await?.or_not_found()?;
        let review = policy_decisions::policy_decision_for_request(request.id).await?;
        let basis = policy_decisions::basis_of(&environment, review.as_ref()).await?;
        record_decision(
            member,
            &environment,
            &tenant,
            &request,
            &basis,
            Outcome::Deny,
            json!({ "review": review.map(|decision| decision.id), "reason": reason }),
        )
        .await?;
        record(member, trace, &request, "publication.refused", Some(reason.clone())).await?;
        Ok(request)
    })
    .await
}

async fn record_decision(
    member: &Member,
    environment: &Environment,
    tenant: &ExternalTenant,
    request: &PublicationRequest,
    evaluation: &Evaluation,
    outcome: Outcome,
    evidence: serde_json::Value,
) -> laravel::Result<()> {
    policy_decisions::record(
        &policy_decisions::Subject {
            environment,
            tenant,
            feature_id: request.feature_id,
            artifact_id: request.artifact_id,
            kind: request.kind,
            request_id: Some(request.id),
            binding_digest: Some(&request.binding_digest),
        },
        evaluation,
        Decider::Provider(member),
        outcome,
        Some(evidence),
    )
    .await?;
    Ok(())
}

pub fn require_waiting(request: &PublicationRequest) -> laravel::Result<()> {
    let message = match request.state {
        PublicationState::AwaitingApproval => return Ok(()),
        PublicationState::Superseded => "The tenant replaced this request with a newer one.",
        PublicationState::Stale => "Something this request was bound to has changed. The tenant must request it again.",
        PublicationState::Refused => "This request was refused.",
        PublicationState::Approved => "This request was already approved.",
    };
    Err(Refusal::with(
        "stale_approval",
        message,
        json!({ "state": request.state }),
    ))
}

async fn current_subject(environment: &Environment, request: &PublicationRequest) -> laravel::Result<Subject> {
    let tenant = ExternalTenant::find(request.tenant_id).await?.or_not_found()?;
    let offer = StudioOffer::find(request.offer_id.or_not_found()?)
        .await?
        .or_not_found()?;
    publication_binding::subject(environment, &tenant, offer).await
}

/// Marks a request stale (naming what changed) and returns the refusal to answer with. Outside
/// a transaction (the first check of an approval) the mark persists; inside one it rolls back
/// with the refused approval, and the next attempt marks it again.
async fn stale(request: &PublicationRequest, changed: Vec<String>) -> laravel::Result<laravel::Error> {
    let now = laravel::now().timestamp();
    let id = request.id;
    let reason = format!("Changed since the request: {}.", changed.join(", "));
    db::query!(
        "UPDATE publication_requests SET state = 'stale', decided_at = {now}, decision_reason = {reason},
                updated_at = {now}
          WHERE id = {id} AND state = 'awaiting_approval'"
    )
    .update()
    .await?;
    Ok(Refusal::with(
        "stale_approval",
        format!(
            "This request is out of date and cannot be approved. {reason} The tenant must review and request it again."
        ),
        json!({ "changed": changed }),
    ))
}

/// The restore a rollback request is bound to, checked again now; refuses (and marks stale) a
/// request whose restore no longer passes or no longer derives the same binding.
async fn fresh_restore(
    environment: &Environment,
    tenant: &ExternalTenant,
    request: &PublicationRequest,
) -> laravel::Result<studio_rollbacks::Restore> {
    let feature = Feature::find(request.feature_id).await?.or_not_found()?;
    let base = match request.base_artifact_id {
        Some(id) => Artifact::find(id).await?.or_not_found()?.digest,
        None => String::new(),
    };
    let target = request.binding["artifact"].as_str().unwrap_or_default().to_owned();
    match studio_rollbacks::prepare(environment, tenant, feature, &target, &base).await {
        Ok(restore) if restore.binding_digest == request.binding_digest => Ok(restore),
        Ok(restore) => {
            let changed = publication_binding::differences(&request.binding, &restore.binding);
            Err(stale(request, changed).await?)
        }
        Err(error) => {
            let Some(refusal) = error.downcast_ref::<Refusal>() else {
                return Err(error);
            };
            let changed = if refusal.code == "stale_revision" {
                "base"
            } else {
                "checks"
            };
            Err(stale(request, vec![changed.to_owned()]).await?)
        }
    }
}

/// Refuses (and marks stale) a request whose binding no longer derives from the current state.
async fn fresh(request: &PublicationRequest, subject: &Subject) -> laravel::Result<()> {
    let derived = publication_binding::derive(subject).await;
    let changed = match &derived {
        Ok((_, digest)) if *digest == request.binding_digest => return Ok(()),
        Ok((binding, _)) => publication_binding::differences(&request.binding, binding),
        Err(error) => vec![changed_check(error)],
    };
    let refusal = stale(request, changed).await?;
    derived?;
    Err(refusal)
}

/// The member a failed check stands for (a newer build, contract or storage), or `checks`.
fn changed_check(error: &laravel::Error) -> String {
    let code = error.downcast_ref::<Refusal>().map(|refusal| refusal.code);
    match code {
        Some("stale_build") => "build",
        Some("stale_contract") => "contract",
        Some("incompatible_storage") => "storage",
        _ => "checks",
    }
    .to_owned()
}

async fn record(
    member: &Member,
    trace: &Trace,
    request: &PublicationRequest,
    action: &str,
    reason: Option<String>,
) -> laravel::Result<()> {
    let application =
        contracts::application_of(&Environment::find(request.environment_id).await?.or_not_found()?).await?;
    audit::record(
        &member.actor(),
        trace,
        audit::Change {
            action,
            subject_type: "publication_request",
            subject_id: request.id.to_string(),
            organization_id: Some(member.organization_id),
            application_id: Some(application.id),
            environment_id: Some(request.environment_id),
            current: Some(json!({ "bindingDigest": request.binding_digest, "state": request.state })),
            reason,
            ..Default::default()
        },
    )
    .await?;
    Ok(())
}
