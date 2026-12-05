//! Publish policies (ADR-0027): per environment, immutable revisions of the provider's
//! `publish-policy` document and a pointer to the current one. Setting a policy is an approval
//! decision in advance (what it permits goes live without a person), so it needs the `Approve`
//! ability, like approving a publication. Every change is audited. An environment without a
//! revision (only possible for rows created outside [`seed`]) is evaluated under the built-in
//! "review-everything" preset: no policy never means automatic publication.

use eachform_protocol::{
    Document, PolicyPreview, PreviewData, PublishPolicy, publish_policy_digest, review_everything_policy,
};
use laravel::db;
use laravel::model::{create, update};
use serde_json::{Value, json};

use crate::actions::access::{Member, Trace};
use crate::actions::{audit, contracts};
use crate::models::{Ability, Environment, EnvironmentPublishPolicy, PublishPolicyRevision};
use crate::support::errors::{OrNotFound, RegistryError};
use crate::support::json;

pub const MAX_BODY_BYTES: usize = 64 * 1024;

/// The policy decisions are evaluated under, now.
#[derive(Debug, Clone)]
pub struct CurrentPolicy {
    /// `None` only for an environment that was never seeded (the built-in preset applies).
    pub revision: Option<PublishPolicyRevision>,
    pub policy: PublishPolicy,
    pub digest: String,
}

/// Parses a policy document through every protocol check and fills in the defaults it may omit
/// (`preview.data: live-read-only`), so the stored form is complete.
pub fn parse(bytes: &[u8]) -> laravel::Result<PublishPolicy> {
    if bytes.len() > MAX_BODY_BYTES {
        return Err(RegistryError::TooLarge(format!("The body is limited to {MAX_BODY_BYTES} bytes.")).into());
    }
    let value = json::protocol_document(Document::PublishPolicy, bytes)?;
    let mut policy: PublishPolicy = json::from_value(value)?;
    if policy.preview.is_none() {
        policy.preview = Some(PolicyPreview {
            data: PreviewData::LiveReadOnly,
        });
    }
    Ok(policy)
}

fn digest_of(policy: &PublishPolicy) -> laravel::Result<String> {
    publish_policy_digest(policy).map_err(|error| RegistryError::conflict(error.to_string()))
}

/// The environment's current policy (the built-in "review-everything" when it has none).
pub async fn current(environment: &Environment) -> laravel::Result<CurrentPolicy> {
    let pointer = EnvironmentPublishPolicy::find(environment.id).await?;
    let Some(pointer) = pointer else {
        let policy = review_everything_policy();
        let digest = digest_of(&policy)?;
        return Ok(CurrentPolicy {
            revision: None,
            policy,
            digest,
        });
    };
    let revision = PublishPolicyRevision::find(pointer.revision_id).await?.or_not_found()?;
    let policy: PublishPolicy = json::from_value(revision.policy.clone())?;
    Ok(CurrentPolicy {
        digest: revision.digest.clone(),
        revision: Some(revision),
        policy,
    })
}

/// Gives a new environment its first revision: "review-everything". Call inside the
/// transaction that creates the environment.
pub async fn seed(environment: &Environment) -> laravel::Result<PublishPolicyRevision> {
    let policy = review_everything_policy();
    store(environment, &policy, None).await
}

async fn store(
    environment: &Environment,
    policy: &PublishPolicy,
    author: Option<i64>,
) -> laravel::Result<PublishPolicyRevision> {
    let digest = digest_of(policy)?;
    let document = serde_json::to_value(policy)?;
    let next = PublishPolicyRevision::query()
        .filter(PublishPolicyRevision::environment_id.eq(environment.id))
        .count()
        .await?
        + 1;
    let revision = create!(PublishPolicyRevision {
        id: laravel::str::uuid7(),
        environment_id: environment.id,
        revision: i64::try_from(next).unwrap_or(i64::MAX),
        digest: digest.as_str(),
        preset: policy.preset.as_str(),
        policy: document,
        authored_by: author,
    })
    .await?;
    match EnvironmentPublishPolicy::find(environment.id).await? {
        Some(mut pointer) => {
            update!(pointer {
                revision_id: revision.id
            })
            .await?;
        }
        None => {
            create!(EnvironmentPublishPolicy {
                environment_id: environment.id,
                revision_id: revision.id,
            })
            .await?;
        }
    }
    Ok(revision)
}

/// `GET …/publish-policy`: the environment's current policy (any member).
pub async fn show(member: &Member, app: &str, environment: &str) -> laravel::Result<(Environment, CurrentPolicy)> {
    member.authorize(Ability::View)?;
    let (_, environment) = member.environment(app, environment).await?;
    let current = current(&environment).await?;
    Ok((environment, current))
}

/// `PUT …/publish-policy`: makes `bytes` (a `publish-policy` document) the current policy as a
/// new revision. Setting the current document again changes nothing (`false`). Serialized with
/// publication decisions by the environment lock, so a decision is made either wholly under the
/// old revision or wholly under the new one.
pub async fn put(
    member: &Member,
    trace: &Trace,
    app: &str,
    environment: &str,
    bytes: &[u8],
) -> laravel::Result<(PublishPolicyRevision, bool)> {
    member.authorize(Ability::Approve)?;
    let (application, environment) = member.environment(app, environment).await?;
    let policy = parse(bytes)?;
    db::transaction(async |_| {
        let environment = contracts::lock_environment(&environment).await?;
        let before = current(&environment).await?;
        if let Some(revision) = &before.revision
            && revision.digest == digest_of(&policy)?
        {
            return Ok((revision.clone(), false));
        }
        let revision = store(&environment, &policy, Some(member.user_id)).await?;
        audit::record(
            &member.actor(),
            trace,
            audit::Change {
                action: "publish_policy.updated",
                subject_type: "publish_policy_revision",
                subject_id: revision.id.to_string(),
                organization_id: Some(member.organization_id),
                application_id: Some(application.id),
                environment_id: Some(environment.id),
                previous: Some(json!({ "digest": before.digest, "preset": before.policy.preset })),
                current: Some(json!({
                    "digest": revision.digest,
                    "revision": revision.revision,
                    "preset": revision.preset,
                })),
                ..Default::default()
            },
        )
        .await?;
        Ok((revision, true))
    })
    .await
}

/// `GET …/publish-policy/revisions`: every revision, newest first (any member).
pub async fn history(member: &Member, app: &str, environment: &str) -> laravel::Result<Vec<PublishPolicyRevision>> {
    member.authorize(Ability::View)?;
    let (_, environment) = member.environment(app, environment).await?;
    PublishPolicyRevision::query()
        .filter(PublishPolicyRevision::environment_id.eq(environment.id))
        .order_by(PublishPolicyRevision::revision.desc())
        .limit(100)
        .get()
        .await
}

/// The policy as the API and Console show it.
pub fn view(environment: &Environment, current: &CurrentPolicy) -> laravel::Result<Value> {
    Ok(json!({
        "environment": environment.name,
        "revision": current.revision.as_ref().map(|revision| revision.revision),
        "digest": current.digest,
        "systemActor": format!("policy:{}", current.digest),
        "authoredBy": current.revision.as_ref().and_then(|revision| revision.authored_by),
        "updatedAt": current.revision.as_ref().map(|revision| revision.created_at),
        "policy": serde_json::to_value(&current.policy)?,
    }))
}

/// One stored revision as the API shows it.
pub fn revision_view(revision: &PublishPolicyRevision) -> Value {
    json!({
        "id": revision.id,
        "revision": revision.revision,
        "digest": revision.digest,
        "preset": revision.preset,
        "authoredBy": revision.authored_by,
        "createdAt": revision.created_at,
        "policy": revision.policy,
    })
}
