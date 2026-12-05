//! Publication requests (ADR-0020): a Studio tenant admin asks for one offered revision in the
//! tenant's own scope; a provider publisher approves exactly the bound artifact and grants in the
//! control plane, which signs the artifact if needed and installs it (new snapshot generation) in
//! one decision. Anything the request was bound to that changed since makes the approval stale.

use laravel::db;
use laravel::model::{create, update};
use laravel::str::Uuid;
use serde::Deserialize;
use serde_json::{Value, json};

use crate::actions::access::{Actor, Member, Trace};
use crate::actions::installations::{self, DesiredInstallation};
use crate::actions::publication_binding::{self, Subject};
use crate::actions::studio::Principal;
use crate::actions::{audit, guard_evidence, releases};
use crate::models::{
    Ability, Artifact, DesiredState, Environment, ExternalTenant, HostApplication, PublicationKind, PublicationRequest,
    PublicationState, StudioOffer,
};
use crate::support::errors::{OrNotFound, Refusal, RegistryError};
use crate::support::{digest, json};

pub const MAX_BODY_BYTES: usize = 4096;
const MAX_REASON: usize = 1000;

/// `POST /api/v1/studio/offers/{offer}/publication`: the binding the tenant reviewed.
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Ask {
    pub binding_digest: String,
}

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

/// `POST …/publication-requests/{id}/refuse`.
#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Refusing {
    pub reason: String,
}

pub fn tenant_actor(principal: &Principal) -> Actor {
    Actor {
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

/// Records the tenant's request for an offered revision, bound to what the tenant reviewed. Asking
/// again with the same binding returns the open request; a different one replaces it.
pub async fn ask(
    principal: &Principal,
    trace: &Trace,
    offer_id: Uuid,
    ask: Ask,
) -> laravel::Result<PublicationRequest> {
    digest::require_digest(&ask.binding_digest)?;
    Box::pin(db::transaction(async |_| {
        let (environment, tenant) = lock_scope(principal).await?;
        let offer = offer_in_scope(principal, offer_id).await?;
        let subject = publication_binding::subject(&environment, &tenant, offer).await?;
        let (binding, binding_digest) = publication_binding::derive(&subject).await?;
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
        if let Some(mut waiting) = waiting {
            if waiting.binding_digest == binding_digest {
                return Ok(waiting);
            }
            update!(waiting {
                state: PublicationState::Superseded,
                decided_at: Some(laravel::now().timestamp()),
                decision_reason: Some("Replaced by a newer request.".to_owned()),
            })
            .await?;
        }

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
            state: PublicationState::AwaitingApproval,
            tenant_actor_id: principal.actor_id.as_str(),
        })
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
                current: Some(json!({ "bindingDigest": binding_digest, "binding": binding })),
                ..Default::default()
            },
        )
        .await?;
        Ok(request)
    }))
    .await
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

/// Approves a waiting request: the quoted artifact and binding digests must be the request's, and
/// the binding derived now must equal the bound one. Signs the artifact (if it is not yet) and
/// installs it for the request's tenant with exactly the bound grants.
pub async fn approve(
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
    let (_, environment, request) = find(member, app, environment_name, id).await?;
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
    let subject = current_subject(&environment, &request).await?;
    fresh(&request, &subject).await?;
    releases::approve(
        member,
        trace,
        subject.run.id,
        &approval.artifact_digest,
        &approval.evidence,
    )
    .await?;

    Box::pin(db::transaction(async |_| {
        let request_id = request.id;
        db::query!("SELECT id FROM publication_requests WHERE id = {request_id} FOR UPDATE")
            .select_one()
            .await?;
        let mut request = PublicationRequest::find(request_id).await?.or_not_found()?;
        require_waiting(&request)?;
        let subject = current_subject(&environment, &request).await?;
        fresh(&request, &subject).await?;
        let grants = &request.binding["grants"];
        let desired = DesiredInstallation {
            artifact_digest: approval.artifact_digest.clone(),
            grants: json::from_value(grants["permissions"].clone())?,
            collections: json::from_value(grants["collections"].clone())?,
            collection_operations: Some(json::from_value(grants["collectionOperations"].clone())?),
        };
        let reason = format!("Studio publication request {request_id}");
        let installation = installations::put_with_reason(
            member,
            trace,
            (
                app,
                environment_name,
                &subject.tenant.external_id,
                &subject.feature.slug,
            ),
            desired,
            Some(&reason),
        )
        .await?;
        db::query!(
            "UPDATE installation_revisions SET publication_request_id = {request_id}
              WHERE id = (SELECT max(id) FROM installation_revisions WHERE installation_id = {installation.id})
                AND artifact_id = {installation.artifact_id}"
        )
        .update()
        .await?;
        update!(request {
            state: PublicationState::Approved,
            decided_by: Some(member.user_id),
            decided_at: Some(laravel::now().timestamp()),
        })
        .await?;
        record(member, trace, &request, "publication.approved", None).await?;
        Ok(request)
    }))
    .await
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
    let (_, _, request) = find(member, app, environment, id).await?;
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
        record(member, trace, &request, "publication.refused", Some(reason.clone())).await?;
        Ok(request)
    })
    .await
}

fn require_waiting(request: &PublicationRequest) -> laravel::Result<()> {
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

/// Refuses (and marks stale) a request whose binding no longer derives from the current state.
async fn fresh(request: &PublicationRequest, subject: &Subject) -> laravel::Result<()> {
    let derived = publication_binding::derive(subject).await;
    let changed = match &derived {
        Ok((_, digest)) if *digest == request.binding_digest => return Ok(()),
        Ok((binding, _)) => publication_binding::differences(&request.binding, binding),
        Err(error) => vec![changed_check(error)],
    };
    let now = laravel::now().timestamp();
    let id = request.id;
    let reason = format!("Changed since the request: {}.", changed.join(", "));
    // Outside a transaction (the first check of an approval) the mark persists; inside one it
    // rolls back with the refused approval, and the next attempt marks it again.
    db::query!(
        "UPDATE publication_requests SET state = 'stale', decided_at = {now}, decision_reason = {reason},
                updated_at = {now}
          WHERE id = {id} AND state = 'awaiting_approval'"
    )
    .update()
    .await?;
    derived?;
    Err(Refusal::with(
        "stale_approval",
        format!(
            "This request is out of date and cannot be approved. {reason} The tenant must review and request it again."
        ),
        json!({ "changed": changed }),
    ))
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
        crate::actions::contracts::application_of(&Environment::find(request.environment_id).await?.or_not_found()?)
            .await?;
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

/// What the provider sees of a request.
pub async fn view(request: &PublicationRequest) -> laravel::Result<Value> {
    let tenant = ExternalTenant::find(request.tenant_id).await?.or_not_found()?;
    let evidence = if request.state == PublicationState::AwaitingApproval {
        let artifact = Artifact::find(request.artifact_id).await?.or_not_found()?;
        guard_evidence::status(&artifact, Some(request.environment_id)).await?
    } else {
        None
    };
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
    }))
}
