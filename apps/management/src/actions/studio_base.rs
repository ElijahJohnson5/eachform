//! The base of a Studio conversation (ADR-0025). A conversation refines the tenant's installed
//! revision. A provider revision is known to the host's engine by its own plans. A revision the
//! tenant published from an earlier Studio conversation is known only here, by its lineage:
//! installed artifact → its tenant-scoped build run → the draft build (`studio_candidates`) of
//! that run → the saved draft plan that build was made from. The lineage is selected by the
//! installed artifact alone (never by a newer draft, a pending request or anything the browser
//! sends) and checked: the candidate is the tenant's and was offered, its manifest digest is the
//! artifact's, and the saved plan is a feature plan of the feature whose canonical digest is the
//! recorded one. The host's engine re-lowers the plan and compares the manifest digest; the
//! control plane cannot lower (it never compiles a plan).
//!
//! It also names what changed when the installation moved on, for stale-base refusals.

use eachform_protocol::Document;
use laravel::str::Uuid;
use serde_json::{Value, json};

use crate::actions::{console_audit, installation_history, studio_supply};
use crate::models::{
    Artifact, CandidateState, DesiredState, Feature, Installation, PublicationKind, PublicationRequest,
    StudioCandidate, StudioConversation, StudioConversationDraft, TurnedOffBy,
};
use crate::support::digest;
use crate::support::errors::{OrNotFound, Refusal};

/// A base published from Studio: the draft build that produced it and the plan it was built from.
#[derive(Debug)]
pub struct Lineage {
    pub candidate: StudioCandidate,
    pub draft: StudioConversationDraft,
}

/// The Studio draft build that produced `artifact` for `tenant`, if any (unchecked).
pub async fn candidate_of(artifact: &Artifact, tenant_id: Uuid) -> laravel::Result<Option<StudioCandidate>> {
    if artifact.scope_tenant_id != Some(tenant_id) {
        return Ok(None);
    }
    StudioCandidate::query()
        .filter(StudioCandidate::build_run_id.eq(artifact.build_run_id) & StudioCandidate::tenant_id.eq(tenant_id))
        .first()
        .await
}

/// `1.1.0 (your Studio draft 2)` or `1.0.0`.
pub fn label(version: &str, candidate: Option<&StudioCandidate>) -> String {
    match candidate {
        Some(candidate) => format!("{version} (your Studio draft {})", candidate.draft_version),
        None => version.to_owned(),
    }
}

fn missing(feature: &Feature, artifact: &Artifact, why: &str) -> laravel::Error {
    Refusal::with(
        "base_missing",
        format!(
            "Studio cannot refine revision {} of {}: {why}. Nothing was changed and your installed revision keeps running. Restore a revision your provider published, or ask your FieldOps provider to publish this change as a revision, then start a new conversation.",
            artifact.version,
            feature_label(feature)
        ),
        json!({ "artifact": artifact.digest }),
    )
}

fn mismatched(feature: &Feature, artifact: &Artifact, candidate: &StudioCandidate, what: &str) -> laravel::Error {
    Refusal::with(
        "base_mismatch",
        format!(
            "Studio cannot refine revision {} of {}: the saved plan of your Studio draft {} does not match the installed build ({what}). Nothing was changed and your installed revision keeps running. Studio does not rebuild or move a revision by itself; ask your FieldOps provider to check it.",
            label(&artifact.version, Some(candidate)),
            feature_label(feature),
            candidate.draft_version
        ),
        json!({ "artifact": artifact.digest, "candidate": candidate.id }),
    )
}

/// The checked lineage of the tenant's installed `artifact`: `None` for a provider revision; a
/// `base_missing` or `base_mismatch` refusal when a Studio-published revision's plan cannot be
/// found or does not match what is installed.
pub async fn lineage(artifact: &Artifact, feature: &Feature, tenant_id: Uuid) -> laravel::Result<Option<Lineage>> {
    match artifact.scope_tenant_id {
        None => return Ok(None),
        Some(scope) if scope != tenant_id => return Err(missing(feature, artifact, "it is not your organization's")),
        Some(_) => {}
    }
    let Some(candidate) = candidate_of(artifact, tenant_id).await? else {
        return Err(missing(
            feature,
            artifact,
            "the Studio draft it was built from is not on record",
        ));
    };
    if candidate.feature_id != feature.id || candidate.state != CandidateState::Ready {
        return Err(mismatched(
            feature,
            artifact,
            &candidate,
            "the build was never offered for review",
        ));
    }
    if artifact.descriptor["manifest"]["digest"] != json!(candidate.manifest_digest) {
        return Err(mismatched(feature, artifact, &candidate, "manifest digest"));
    }
    let Some(draft) = StudioConversationDraft::query()
        .filter(
            StudioConversationDraft::conversation_id.eq(candidate.conversation_id)
                & StudioConversationDraft::version.eq(candidate.draft_version),
        )
        .first()
        .await?
    else {
        return Err(missing(
            feature,
            artifact,
            &format!(
                "the saved plan of your Studio draft {} is not on record",
                candidate.draft_version
            ),
        ));
    };
    if draft.plan_digest != candidate.plan_digest || draft.manifest_digest != candidate.manifest_digest {
        return Err(mismatched(feature, artifact, &candidate, "recorded digests"));
    }
    if digest::of_json(&draft.plan)? != candidate.plan_digest {
        return Err(mismatched(feature, artifact, &candidate, "plan digest"));
    }
    if eachform_protocol::validate_value(Document::FeaturePlan, &draft.plan).is_err()
        || draft.plan["feature"]["id"] != feature.slug.as_str()
    {
        return Err(mismatched(feature, artifact, &candidate, "not a plan of this feature"));
    }
    Ok(Some(Lineage { candidate, draft }))
}

/// A Studio-published base must be pinned to the catalog and contract the conversation uses.
pub fn require_pins(
    lineage: &Lineage,
    feature: &Feature,
    artifact: &Artifact,
    catalog: &str,
    contract: &str,
) -> laravel::Result<()> {
    let pins = &lineage.draft.plan["pins"];
    if pins["catalog"] == catalog && pins["contract"] == contract {
        return Ok(());
    }
    Err(Refusal::with(
        "base_pins_changed",
        format!(
            "Revision {} of {} was written for an earlier version of what FieldOps offers features, so Studio cannot refine it as it is. Nothing was changed and it keeps running. Ask your FieldOps provider for a revision of the current version, or restore one, then start a new conversation.",
            label(&artifact.version, Some(&lineage.candidate)),
            feature_label(feature)
        ),
        json!({ "plan": pins, "catalog": catalog, "contract": contract }),
    ))
}

/// The conversation's base as recorded at start, re-checked now: `None` for a provider base (or
/// one recorded before lineage existed), else the lineage, which must still be the recorded one.
pub async fn recorded(conversation: &StudioConversation, feature: &Feature) -> laravel::Result<Option<Lineage>> {
    let (Some(candidate_id), Some(plan_digest)) = (conversation.base_candidate_id, &conversation.base_plan_digest)
    else {
        return Ok(None);
    };
    let artifact = Artifact::find(conversation.base_artifact_id.or_not_found()?)
        .await?
        .or_not_found()?;
    let lineage = lineage(&artifact, feature, conversation.tenant_id)
        .await?
        .ok_or_else(|| {
            missing(
                feature,
                &artifact,
                "the Studio draft it was built from is not on record",
            )
        })?;
    if lineage.candidate.id != candidate_id || &lineage.draft.plan_digest != plan_digest {
        return Err(mismatched(feature, &artifact, &lineage.candidate, "recorded lineage"));
    }
    require_pins(
        &lineage,
        feature,
        &artifact,
        &conversation.catalog_digest,
        &conversation.contract_digest,
    )?;
    Ok(Some(lineage))
}

/// The base as the host relay reads it: what it is, since when, and the plan when its lineage
/// checks (else the refusal as a `problem`).
pub async fn view(conversation: &StudioConversation, feature: &Feature) -> laravel::Result<Value> {
    if conversation.base_artifact_id.is_none() {
        return Ok(Value::Null);
    }
    let recorded_candidate = match conversation.base_candidate_id {
        Some(id) => StudioCandidate::find(id).await?,
        None => None,
    };
    let origin = match (&recorded_candidate, &conversation.base_plan_digest) {
        (Some(candidate), Some(plan)) => json!({
            "kind": "studio_draft",
            "conversation": candidate.conversation_id,
            "draftVersion": candidate.draft_version,
            "planDigest": plan,
            "manifestDigest": candidate.manifest_digest,
        }),
        _ => json!({ "kind": "provider" }),
    };
    let (plan, problem) = match recorded(conversation, feature).await {
        Ok(Some(lineage)) => (lineage.draft.plan, Value::Null),
        Ok(None) => (studio_supply::provider_plan(conversation).await?, Value::Null),
        Err(error) => match error.downcast_ref::<Refusal>() {
            Some(refusal) => (Value::Null, json!({ "code": refusal.code, "message": refusal.message })),
            None => return Err(error),
        },
    };
    Ok(json!({
        "version": conversation.base_version,
        "artifactDigest": conversation.base_artifact_digest,
        "manifestDigest": conversation.base_manifest_digest,
        "installedAt": installed_at(conversation).await?,
        "origin": origin,
        "plan": plan,
        "problem": problem,
    }))
}

/// When the base revision last became the tenant's current one (`null` if it no longer is).
async fn installed_at(conversation: &StudioConversation) -> laravel::Result<Value> {
    let installation = Installation::query()
        .filter(
            Installation::environment_id.eq(conversation.environment_id)
                & Installation::tenant_id.eq(conversation.tenant_id)
                & Installation::feature_id.eq(conversation.feature_id),
        )
        .first()
        .await?;
    let Some(installation) = installation else {
        return Ok(Value::Null);
    };
    let mut since = Value::Null;
    let mut previous = None;
    for revision in installation_history::revisions(installation.id).await? {
        if Some(revision.artifact_id) == conversation.base_artifact_id && previous != Some(revision.artifact_id) {
            since = json!(revision.created_at);
        } else if Some(revision.artifact_id) != conversation.base_artifact_id {
            since = Value::Null;
        }
        previous = Some(revision.artifact_id);
    }
    Ok(since)
}

/// How the tenant's installation of `feature` came to be what it is now, for the host's engine:
/// `{ artifactDigest, version, origin, cause }`, `null` when not installed or turned off.
pub async fn installed_view(environment_id: Uuid, tenant_id: Uuid, feature: &Feature) -> laravel::Result<Value> {
    let Some((installation, artifact)) = installation_of(environment_id, tenant_id, feature).await? else {
        return Ok(Value::Null);
    };
    if installation.desired_state != DesiredState::Enabled {
        return Ok(Value::Null);
    }
    let candidate = candidate_of(&artifact, tenant_id).await?;
    Ok(json!({
        "artifactDigest": artifact.digest,
        "version": artifact.version,
        "origin": match &candidate {
            Some(candidate) => json!({ "kind": "studio_draft", "draftVersion": candidate.draft_version }),
            None => json!({ "kind": "provider" }),
        },
        "cause": cause(&installation).await?,
    }))
}

async fn installation_of(
    environment_id: Uuid,
    tenant_id: Uuid,
    feature: &Feature,
) -> laravel::Result<Option<(Installation, Artifact)>> {
    let installation = Installation::query()
        .filter(
            Installation::environment_id.eq(environment_id)
                & Installation::tenant_id.eq(tenant_id)
                & Installation::feature_id.eq(feature.id),
        )
        .first()
        .await?;
    match installation {
        Some(installation) => {
            let artifact = Artifact::find(installation.artifact_id).await?.or_not_found()?;
            Ok(Some((installation, artifact)))
        }
        None => Ok(None),
    }
}

/// History causes that only turned the installation off or on again (ADR-0043).
const SWITCH_CAUSES: [&str; 3] = ["studio.turned_off", "studio.turned_on", "installation.enabled"];

/// What made the installation current: `published` (a Studio request approved), `restored` (a
/// Studio restore), `provider_restored`, `provider_disabled` or `provider_installed`.
async fn cause(installation: &Installation) -> laravel::Result<&'static str> {
    let revisions = installation_history::revisions(installation.id).await?;
    // Turning it on again (ADR-0043) puts back what was current before it was turned off.
    let Some(latest) = revisions
        .iter()
        .rev()
        .find(|revision| !SWITCH_CAUSES.contains(&revision.cause.as_str()))
    else {
        return Ok("provider_installed");
    };
    if let Some(id) = latest.publication_request_id
        && let Some(request) = PublicationRequest::find(id).await?
    {
        return Ok(match request.kind {
            PublicationKind::Publish => "published",
            PublicationKind::Rollback => "restored",
        });
    }
    Ok(match latest.cause.as_str() {
        "installation.rolled_back" => "provider_restored",
        "installation.disabled" => "provider_disabled",
        _ => "provider_installed",
    })
}

/// What the tenant's installation of `feature` is now, as a clause: "revision 1.2.0 (your Studio
/// draft 1) was published", "… was restored", "… was installed by your provider", or "it is no
/// longer installed".
pub async fn change(environment_id: Uuid, tenant_id: Uuid, feature: &Feature) -> laravel::Result<String> {
    let Some((installation, artifact)) = installation_of(environment_id, tenant_id, feature).await? else {
        return Ok("it is no longer installed".to_owned());
    };
    let candidate = candidate_of(&artifact, tenant_id).await?;
    let revision = format!("revision {}", label(&artifact.version, candidate.as_ref()));
    if installation.desired_state != DesiredState::Enabled {
        return Ok(match installation.turned_off_by {
            Some(TurnedOffBy::Tenant) => format!("{revision} was turned off by your team"),
            _ => format!("{revision} was turned off by your provider"),
        });
    }
    Ok(match cause(&installation).await? {
        "published" => format!("{revision} was published"),
        "restored" => format!("{revision} was restored"),
        "provider_restored" => format!("{revision} was restored by your provider"),
        _ => format!("{revision} was installed by your provider"),
    })
}

/// The label of a conversation's base: `revision 1.1.0 (your Studio draft 2)`, `revision 1.0.0`,
/// or `nothing (a new feature)`.
pub async fn base_label(conversation: &StudioConversation) -> laravel::Result<String> {
    let Some(version) = &conversation.base_version else {
        return Ok("nothing (a new feature)".to_owned());
    };
    let candidate = match conversation.base_candidate_id {
        Some(id) => StudioCandidate::find(id).await?,
        None => None,
    };
    Ok(format!("revision {}", label(version, candidate.as_ref())))
}

/// How people name a feature in a refusal, as Studio Home and the Console show it: the name its
/// organization gave it, else one made from the provider's id (`equipment-management` becomes
/// "Equipment management"), else (a tenant's own feature without a name) "your own feature".
pub fn feature_label(feature: &Feature) -> String {
    feature_name(feature).unwrap_or_else(|| "your own feature".to_owned())
}

/// A feature's name for people, or `None` for a tenant's own feature that has none yet.
pub fn feature_name(feature: &Feature) -> Option<String> {
    let given = feature
        .display_name
        .as_deref()
        .map(str::trim)
        .filter(|name| !name.is_empty());
    match given {
        Some(name) => Some(name.to_owned()),
        None if feature.owner_tenant_id.is_some() || Feature::is_studio_slug(&feature.slug) => None,
        None => Some(console_audit::humanize(&feature.slug)),
    }
}

/// The refusal for a conversation whose base is no longer what the tenant runs (for a new
/// feature: it was published meanwhile), naming the change; `since` says what started from the
/// base, `outcome` what was not done.
pub async fn stale(
    principal: &crate::actions::studio::Principal,
    feature: &Feature,
    conversation: &StudioConversation,
    (since, outcome): (&str, &str),
    details: Value,
) -> laravel::Error {
    let change = match change(principal.environment_id, principal.tenant_id, feature).await {
        Ok(change) => change,
        Err(error) => return error,
    };
    let message = if conversation.base_version.is_none() {
        format!(
            "{} was published after {since}: {change}. {outcome}; start a new conversation to change the published revision.",
            feature_label(feature)
        )
    } else {
        let base = match base_label(conversation).await {
            Ok(base) => base,
            Err(error) => return error,
        };
        format!(
            "Your organization's installed {} changed after {since} from {base}: {change}. {outcome}; start a new conversation from the installed revision.",
            feature_label(feature)
        )
    };
    Refusal::with("stale_base", message, details)
}
