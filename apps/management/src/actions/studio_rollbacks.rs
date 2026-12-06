//! Studio rollback (ADR-0020, ADR-0027): a tenant admin restores a revision this tenant had
//! installed before, through a new managed deployment (a new snapshot generation), with the
//! feature's identity and records kept. It is refused when the installed revision moved on since
//! the tenant looked, or when the revision could not keep the records saved since (the protocol's
//! storage compatibility check, no migration engine).
//!
//! A restore has no exception from the publish policy (plan §6.5): it is evaluated like a
//! publish, over the change facts from the installed revision to the restored one. The prior
//! approval is recorded on the decision as evidence and replaces no check. Permitted, it is
//! restored at once; otherwise it waits for a provider review or is denied.

use laravel::db;
use laravel::model::{create, update};
use laravel::str::Uuid;
use serde::Deserialize;
use serde_json::{Value, json};

use crate::actions::access::{Actor, Trace};
use crate::actions::installation_history::{self, StorageIssue};
use crate::actions::policy_decisions::{self, Decider, Evaluation};
use crate::actions::publication_requests::{lock_scope, policy_denied, tenant_actor};
use crate::actions::studio::Principal;
use crate::actions::{
    audit, catalogs, change_facts, contracts, installation_rules, region_occupancy, snapshots, studio_base,
    studio_features,
};
use crate::models::{
    Artifact, DesiredState, Environment, ExternalTenant, Feature, Installation, InstallationRevision, PublicationKind,
    PublicationRequest, PublicationState,
};
use crate::support::digest;
use crate::support::errors::{OrNotFound, Refusal};
use crate::support::names::{CollectionOperations, Names};

pub const MAX_BODY_BYTES: usize = 1024;

/// `POST /api/v1/studio/features/{feature}/rollback`.
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RollbackAsk {
    /// The historical revision to restore.
    pub target_artifact_digest: String,
    /// The revision the tenant saw as current.
    pub expected_artifact_digest: String,
}

/// A checked restore: what it installs, with its binding.
#[derive(Debug)]
pub struct Restore {
    pub feature: Feature,
    pub installation: Installation,
    pub current: Artifact,
    pub target: Artifact,
    pub grants: Names,
    pub collections: Names,
    pub collection_operations: CollectionOperations,
    pub binding: Value,
    pub binding_digest: String,
    /// The installation revision the target was installed at last (its prior approval).
    pub restored: InstallationRevision,
}

/// Checks a restore of `target_digest` over the installed `expected_digest` for `tenant`, under
/// every current check (the environment must be locked): the installed revision, the target's
/// approval, the active contract and storage compatibility with every layout records may have.
pub async fn prepare(
    environment: &Environment,
    tenant: &ExternalTenant,
    feature: Feature,
    target_digest: &str,
    expected_digest: &str,
) -> laravel::Result<Restore> {
    let installation = Installation::query()
        .filter(
            Installation::environment_id.eq(environment.id)
                & Installation::tenant_id.eq(tenant.id)
                & Installation::feature_id.eq(feature.id),
        )
        .first()
        .await?
        .or_not_found()?;
    let history = installation_history::revisions(installation.id).await?;
    let target = Artifact::query()
        .filter(Artifact::digest.eq(target_digest) & Artifact::feature_id.eq(feature.id))
        .first()
        .await?
        .filter(|target| history.iter().any(|revision| revision.artifact_id == target.id))
        .or_not_found()?;
    let current = Artifact::find(installation.artifact_id).await?.or_not_found()?;
    // A turned-off feature is turned on before it is restored (ADR-0043): a restore puts a
    // revision in front of the team, and a turned-off one holds no region or menu to check.
    if installation.desired_state != DesiredState::Enabled {
        return Err(Refusal::plain(
            "turned_off",
            format!(
                "\u{201c}{}\u{201d} is turned off for your organization. Turn it on again first, then restore an earlier version.",
                studio_base::feature_label(&feature)
            ),
        ));
    }
    if current.digest != expected_digest {
        return Err(Refusal::with(
            "stale_revision",
            "The installed revision changed since you looked. Reload and choose again.",
            json!({ "current": current.digest }),
        ));
    }
    if target.id == current.id {
        return Err(Refusal::plain(
            "already_active",
            "This revision is already the current one.",
        ));
    }
    if !target.is_approved() {
        return Err(Refusal::plain(
            "rollback_incompatible",
            "This revision is no longer approved.",
        ));
    }
    installation_rules::require_compatible(environment, &target)
        .await
        .map_err(|_| {
            Refusal::plain(
                "rollback_incompatible",
                format!(
                    "Revision {} cannot be restored: it needs parts of FieldOps the current application contract no longer provides.",
                    target.version
                ),
            )
        })?;
    if let Some(occupied) = region_occupancy::conflict(
        environment,
        tenant.id,
        feature.id,
        &target,
        region_occupancy::Reader::Tenant,
    )
    .await?
    {
        return Err(occupied.refusal());
    }
    let issues = installation_history::storage_issues(&target, &history).await?;
    if !issues.is_empty() {
        return Err(Refusal::with(
            "rollback_incompatible",
            incompatible_message(&target.version, &issues),
            json!({ "issues": issues }),
        ));
    }

    // The grants that revision had, as far as it still requests them.
    let restored = history
        .iter()
        .rev()
        .find(|revision| revision.artifact_id == target.id)
        .or_not_found()?
        .clone();
    let requested = target.requested_permissions();
    let grants = Names::new(
        restored
            .grants
            .as_slice()
            .iter()
            .filter(|g| requested.contains(g))
            .cloned(),
    );
    let collections = Names::new(
        restored
            .collections
            .as_slice()
            .iter()
            .filter(|c| target.collections.contains(c))
            .cloned(),
    );
    let collection_operations = restored.collection_operations.within(&collections);
    let binding = json!({
        "binding": 1,
        "kind": "rollback",
        "environment": environment.id,
        "tenant": tenant.external_id,
        "feature": feature.slug,
        "version": target.version,
        "artifact": target.digest,
        "manifest": target.descriptor["manifest"]["digest"],
        "contract": target.contract_digest,
        "grants": {
            "permissions": grants,
            "collections": collections,
            "collectionOperations": collection_operations,
        },
        "base": { "artifact": current.digest },
    });
    let binding_digest = digest::of_json(&binding)?;
    Ok(Restore {
        feature,
        installation,
        current,
        target,
        grants,
        collections,
        collection_operations,
        binding,
        binding_digest,
        restored,
    })
}

/// The change facts of a restore, with the environment's newest catalog for the active contract
/// (a restore has no offer pinning one); `catalog_unavailable` when there is none.
pub async fn facts(
    environment: &Environment,
    tenant: &ExternalTenant,
    restore: &Restore,
) -> laravel::Result<change_facts::Derived> {
    let active = contracts::active(environment)
        .await?
        .ok_or_else(|| Refusal::plain("stale_contract", "The environment has no active contract."))?;
    let catalog = catalogs::latest_for_contract(environment, &active.digest)
        .await?
        .ok_or_else(|| {
            Refusal::plain(
                "catalog_unavailable",
                "No capability catalog of the active contract is registered for the environment.",
            )
        })?;
    change_facts::derive(environment, tenant, &restore.target.digest, &catalog.digest).await
}

/// What a restore relies on from before: the revision's approval and the request that installed
/// it. Evidence only: every check runs again.
pub fn prior_approval(restore: &Restore) -> Value {
    json!({
        "priorApproval": {
            "artifact": restore.target.digest,
            "approvedAt": restore.target.approved_at,
            "approvedBy": restore.target.approved_by,
            "installedAt": restore.restored.created_at,
            "publicationRequest": restore.restored.publication_request_id,
        }
    })
}

/// Evaluates the current policy over a checked restore (environment locked).
pub async fn evaluate(
    environment: &Environment,
    tenant: &ExternalTenant,
    restore: &Restore,
) -> laravel::Result<Evaluation> {
    let facts = policy_decisions::facts_or_unavailable(facts(environment, tenant, restore).await)?;
    policy_decisions::evaluate(environment, tenant, restore.feature.id, &restore.target, facts).await
}

/// Who a restore is carried out for, in the audit log.
#[derive(Debug)]
pub struct Executor<'a> {
    pub actor: &'a Actor,
    pub organization_id: Uuid,
    pub application_id: Uuid,
}

/// Installs a checked restore for `request` (environment locked): the earlier artifact with the
/// grants it still requests, a history row, the audit event and a new snapshot generation.
/// Waiting requests of the feature go stale: the installed revision changes under them.
pub async fn apply(
    environment: &Environment,
    restore: Restore,
    request: &PublicationRequest,
    executor: &Executor<'_>,
    trace: &Trace,
) -> laravel::Result<Installation> {
    let now = laravel::now().timestamp();
    db::query!(
        "UPDATE publication_requests
            SET state = 'stale', decided_at = {now}, updated_at = {now},
                decision_reason = 'A rollback changed the installed revision.'
          WHERE environment_id = {environment.id} AND tenant_id = {request.tenant_id}
            AND feature_id = {restore.feature.id} AND state = 'awaiting_approval' AND id <> {request.id}"
    )
    .update()
    .await?;
    let Restore {
        mut installation,
        current,
        target,
        grants,
        collections,
        collection_operations,
        binding_digest,
        ..
    } = restore;
    update!(installation {
        artifact_id: target.id,
        previous_artifact_id: Some(current.id),
        grants: grants.clone(),
        collections: collections.clone(),
        collection_operations: collection_operations.clone(),
    })
    .await?;
    installation_history::append(&installation, "studio.rolled_back", Some(request.id)).await?;
    audit::record(
        executor.actor,
        trace,
        audit::Change {
            action: "installation.rolled_back",
            subject_type: "installation",
            subject_id: installation.id.to_string(),
            organization_id: Some(executor.organization_id),
            application_id: Some(executor.application_id),
            environment_id: Some(environment.id),
            previous: Some(json!({ "artifact": current.digest, "version": current.version })),
            current: Some(json!({
                "artifact": target.digest,
                "version": target.version,
                "publicationRequest": request.id,
                "bindingDigest": binding_digest,
            })),
            reason: Some("Studio rollback".to_owned()),
        },
    )
    .await?;
    snapshots::enqueue(environment, "studio.rollback").await?;
    Ok(installation)
}

enum Restored {
    Request(Box<PublicationRequest>),
    Denied(Box<Evaluation>, Uuid),
}

pub async fn rollback(
    principal: &Principal,
    trace: &Trace,
    feature_slug: &str,
    ask: RollbackAsk,
) -> laravel::Result<PublicationRequest> {
    digest::require_digest(&ask.target_artifact_digest)?;
    digest::require_digest(&ask.expected_artifact_digest)?;
    let outcome = Box::pin(db::transaction(async |_| {
        let (environment, tenant) = lock_scope(principal).await?;
        let feature = studio_features::in_scope(principal, feature_slug).await?;
        let environment = contracts::lock_environment(&environment).await?;
        let restore = prepare(
            &environment,
            &tenant,
            feature,
            &ask.target_artifact_digest,
            &ask.expected_artifact_digest,
        )
        .await?;
        let evaluation = evaluate(&environment, &tenant, &restore).await?;
        let evidence = Some(prior_approval(&restore));
        let decision_subject = |request_id: Option<Uuid>| policy_decisions::Subject {
            environment: &environment,
            tenant: &tenant,
            feature_id: restore.feature.id,
            artifact_id: restore.target.id,
            kind: PublicationKind::Rollback,
            request_id,
            binding_digest: Some(restore.binding_digest.as_str()),
        };
        let outcome = evaluation.outcome();
        if outcome == eachform_protocol::Outcome::Deny {
            let decision = policy_decisions::record_denial(&decision_subject(None), &evaluation).await?;
            return Ok(Restored::Denied(Box::new(evaluation), decision.id));
        }
        let permitted = outcome == eachform_protocol::Outcome::Permit;
        let now = laravel::now().timestamp();
        if !permitted {
            db::query!(
                "UPDATE publication_requests
                    SET state = 'superseded', decided_at = {now}, updated_at = {now},
                        decision_reason = 'Replaced by a restore request.'
                  WHERE environment_id = {environment.id} AND tenant_id = {tenant.id}
                    AND feature_id = {restore.feature.id} AND state = 'awaiting_approval'"
            )
            .update()
            .await?;
        }
        let request = create!(PublicationRequest {
            id: laravel::str::uuid7(),
            environment_id: environment.id,
            tenant_id: tenant.id,
            feature_id: restore.feature.id,
            kind: PublicationKind::Rollback,
            offer_id: None::<Uuid>,
            artifact_id: restore.target.id,
            base_artifact_id: Some(restore.current.id),
            binding: restore.binding.clone(),
            binding_digest: restore.binding_digest.as_str(),
            state: if permitted {
                PublicationState::Approved
            } else {
                PublicationState::AwaitingApproval
            },
            tenant_actor_id: principal.actor_id.as_str(),
            decided_at: permitted.then_some(now),
            decision_reason: permitted.then(|| "Restored under the publish policy.".to_owned()),
        })
        .await?;
        policy_decisions::record(
            &decision_subject(Some(request.id)),
            &evaluation,
            Decider::Policy,
            outcome,
            evidence,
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
                    "kind": "rollback",
                    "bindingDigest": request.binding_digest,
                    "decision": outcome.as_str(),
                    "rules": evaluation.decision.rules,
                })),
                ..Default::default()
            },
        )
        .await?;
        if permitted {
            policy_decisions::require_unguarded(&evaluation)?;
            let actor = policy_actor(&evaluation);
            apply(
                &environment,
                restore,
                &request,
                &Executor {
                    actor: &actor,
                    organization_id: principal.organization_id,
                    application_id: principal.application_id,
                },
                trace,
            )
            .await?;
        }
        Ok(Restored::Request(Box::new(request)))
    }))
    .await?;
    match outcome {
        Restored::Request(request) => Ok(*request),
        Restored::Denied(evaluation, decision) => Err(policy_denied(&evaluation, Some(decision))),
    }
}

/// The publish policy's system actor, `policy:<digest>`.
pub fn policy_actor(evaluation: &Evaluation) -> Actor {
    Actor {
        kind: "policy",
        id: format!("policy:{}", evaluation.policy.digest),
    }
}

/// Why a revision cannot take the records saved since, in words a tenant admin can act on.
fn incompatible_message(version: &str, issues: &[StorageIssue]) -> String {
    let reasons: Vec<String> = issues
        .iter()
        .map(|issue| {
            let collection = issue.at.split('.').next().unwrap_or(&issue.at);
            match issue.code.as_str() {
                "version_decreased" => format!(
                    "'{collection}' records may have been saved by revision {} in a newer layout that revision {version} cannot keep",
                    issue.against_version
                ),
                "collection_removed" => format!("revision {version} has no '{collection}' records, which revision {} keeps", issue.against_version),
                "property_removed" => format!("revision {version} would drop the field '{}' that revision {} saves", issue.at, issue.against_version),
                code => format!("'{}' differs from revision {} ({code})", issue.at, issue.against_version),
            }
        })
        .collect();
    format!(
        "Revision {version} cannot be restored: {}. Your records are unchanged and the current revision keeps running.",
        reasons.join("; ")
    )
}
