//! Studio authoring conversations (ADR-0023): a tenant admin refines an installed feature with
//! Studio. The host's authoring engine proposes and checks drafts; the control plane keeps the
//! conversation in the tenant's scope, pins it to the installed base revision and the catalog and
//! contract digests, bounds it, and saves each turn with compare-and-set on the conversation
//! version and the installed base. A draft is only a proposal: nothing here builds, signs,
//! installs or publishes it. A base the tenant published from an earlier conversation is
//! refined from its recorded, checked lineage (ADR-0025, `studio_base.rs`).

use laravel::db;
use laravel::model::{create, update};
use laravel::str::Uuid;
use serde::Deserialize;
use serde_json::{Value, json};

use crate::actions::publication_requests::{lock_scope, tenant_actor};
use crate::actions::studio::Principal;
use crate::actions::studio_conversation_input::{self as input, TurnReply};
use crate::actions::{studio_base, studio_candidate_status};
use crate::models::{
    Artifact, ConversationState, DesiredState, Feature, Installation, StudioConversation, StudioConversationDraft,
    StudioConversationTurn,
};
use crate::support::digest;
use crate::support::errors::{OrNotFound, Refusal};

pub const MAX_START_BYTES: usize = 1024;
pub const MAX_TURN_BYTES: usize = 96 * 1024;
/// Administrator requests one conversation takes.
pub const MAX_AUTHOR_TURNS: i64 = 20;
/// Conversations one tenant keeps.
pub const MAX_CONVERSATIONS_PER_TENANT: u64 = 50;

/// `POST /api/v1/studio/conversations`.
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Start {
    pub feature: String,
    pub catalog_digest: String,
    pub contract_digest: String,
}

/// `POST /api/v1/studio/conversations/{id}/turns`: one turn the host's engine produced.
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Turn {
    pub expected_version: i64,
    pub base_artifact_digest: String,
    pub state: ConversationState,
    pub message: input::Message,
    pub reply: TurnReply,
    pub draft: Option<input::Draft>,
}

/// The tenant's enabled installation of a provider feature, with its artifact.
pub(crate) async fn installed(principal: &Principal, feature: &Feature) -> laravel::Result<Option<Artifact>> {
    let installation = Installation::query()
        .filter(
            Installation::environment_id.eq(principal.environment_id)
                & Installation::tenant_id.eq(principal.tenant_id)
                & Installation::feature_id.eq(feature.id)
                & Installation::desired_state.eq(DesiredState::Enabled),
        )
        .first()
        .await?;
    match installation {
        Some(installation) => Artifact::find(installation.artifact_id).await,
        None => Ok(None),
    }
}

/// Starts refining the tenant's installed revision of `feature`.
pub async fn start(principal: &Principal, start: Start) -> laravel::Result<Value> {
    digest::require_digest(&start.catalog_digest)?;
    digest::require_digest(&start.contract_digest)?;
    let conversation = Box::pin(db::transaction(async |_| {
        let (_, tenant) = lock_scope(principal).await?;
        let feature = Feature::query()
            .filter(
                Feature::application_id.eq(principal.application_id)
                    & Feature::slug.eq(start.feature.as_str())
                    & Feature::owner_tenant_id.is_null(),
            )
            .first()
            .await?
            .or_not_found()?;
        if principal.contract_digest.as_deref() != Some(start.contract_digest.as_str()) {
            return Err(Refusal::plain(
                "stale_contract",
                "FieldOps changed what it offers features since Studio loaded. Reload Studio and start again.",
            ));
        }
        let Some(base) = installed(principal, &feature).await? else {
            return Err(Refusal::plain(
                "not_installed",
                format!(
                    "{} is not installed for your organization, so Studio has nothing to refine.",
                    feature.slug
                ),
            ));
        };
        let kept = StudioConversation::query()
            .filter(
                StudioConversation::environment_id.eq(principal.environment_id)
                    & StudioConversation::tenant_id.eq(tenant.id),
            )
            .count()
            .await?;
        if kept >= MAX_CONVERSATIONS_PER_TENANT {
            return Err(Refusal::plain(
                "conversation_limit",
                format!(
                    "Your organization has reached its limit of {MAX_CONVERSATIONS_PER_TENANT} Studio conversations."
                ),
            ));
        }
        let manifest_digest = base.descriptor["manifest"]["digest"]
            .as_str()
            .filter(|text| digest::is_digest(text))
            .or_not_found()?
            .to_owned();
        // A revision published from Studio is refined from the plan its build was made from.
        let lineage = studio_base::lineage(&base, &feature, tenant.id).await?;
        if let Some(lineage) = &lineage {
            studio_base::require_pins(lineage, &feature, &base, &start.catalog_digest, &start.contract_digest)?;
        }
        create!(StudioConversation {
            id: laravel::str::uuid7(),
            environment_id: principal.environment_id,
            tenant_id: tenant.id,
            feature_id: feature.id,
            base_artifact_id: base.id,
            base_version: base.version.as_str(),
            base_artifact_digest: base.digest.as_str(),
            base_manifest_digest: manifest_digest.as_str(),
            catalog_digest: start.catalog_digest.as_str(),
            contract_digest: start.contract_digest.as_str(),
            tenant_actor_id: tenant_actor(principal).id.as_str(),
            version: 0_i64,
            state: ConversationState::Open,
            author_turns: 0_i64,
            draft_version: 0_i64,
            base_candidate_id: lineage.as_ref().map(|lineage| lineage.candidate.id),
            base_plan_digest: lineage.map(|lineage| lineage.draft.plan_digest),
        })
        .await
    }))
    .await?;
    view(principal, &conversation).await
}

/// A conversation of the principal's tenant (any other id is not found).
pub(crate) async fn in_scope(principal: &Principal, id: Uuid) -> laravel::Result<StudioConversation> {
    StudioConversation::query()
        .filter(
            StudioConversation::id.eq(id)
                & StudioConversation::environment_id.eq(principal.environment_id)
                & StudioConversation::tenant_id.eq(principal.tenant_id),
        )
        .first()
        .await?
        .or_not_found()
}

/// `GET /api/v1/studio/conversations/{id}`.
pub async fn show(principal: &Principal, id: Uuid) -> laravel::Result<Value> {
    let conversation = in_scope(principal, id).await?;
    view(principal, &conversation).await
}

/// Saves one turn, unless the conversation or the installed base changed since the engine read
/// them, the conversation is out of turns, or the draft does not match the conversation's pins.
pub async fn record(principal: &Principal, id: Uuid, turn: Turn) -> laravel::Result<Value> {
    digest::require_digest(&turn.base_artifact_digest)?;
    let conversation = Box::pin(db::transaction(async |_| {
        lock_scope(principal).await?;
        let tenant_id = principal.tenant_id;
        db::query!("SELECT id FROM studio_conversations WHERE id = {id} AND tenant_id = {tenant_id} FOR UPDATE")
            .select_one()
            .await?
            .or_not_found()?;
        let mut conversation = in_scope(principal, id).await?;
        let feature = Feature::find(conversation.feature_id).await?.or_not_found()?;
        let current = installed(principal, &feature).await?;
        if current.as_ref().map(|artifact| artifact.digest.as_str()) != Some(conversation.base_artifact_digest.as_str())
            || turn.base_artifact_digest != conversation.base_artifact_digest
        {
            return Err(Refusal::with(
                "stale_base",
                format!(
                    "Your organization's installed {} changed after this conversation started from revision {}: {}. Nothing was changed; start a new conversation from the installed revision.",
                    feature.slug,
                    studio_base::base_label(&conversation).await?,
                    studio_base::change(principal.environment_id, principal.tenant_id, &feature).await?
                ),
                json!({ "current": current.map(|artifact| artifact.digest) }),
            ));
        }
        studio_base::recorded(&conversation, &feature).await?;
        if turn.expected_version != conversation.version {
            return Err(Refusal::with(
                "stale_draft",
                "This conversation changed in another window. Nothing was changed; reload it and send your request again.",
                json!({ "version": conversation.version }),
            ));
        }
        if conversation.author_turns >= MAX_AUTHOR_TURNS {
            return Err(Refusal::plain(
                "turn_limit",
                format!("This conversation has reached its limit of {MAX_AUTHOR_TURNS} requests. Start a new conversation to continue."),
            ));
        }
        input::check(&turn, &feature.slug, &conversation.catalog_digest, &conversation.contract_digest)?;

        let version = conversation.version + 1;
        let seq = conversation.version * 2;
        create!(StudioConversationTurn {
            conversation_id: conversation.id,
            seq,
            author: "admin",
            kind: "message",
            body: json!({ "text": turn.message.text }),
            conversation_version: version,
        })
        .await?;
        create!(StudioConversationTurn {
            conversation_id: conversation.id,
            seq: seq + 1,
            author: "studio",
            kind: turn.reply.kind.as_str(),
            body: turn.reply.body.clone(),
            conversation_version: version,
        })
        .await?;
        let draft_version = match &turn.draft {
            Some(draft) => {
                let next = conversation.draft_version + 1;
                create!(StudioConversationDraft {
                    conversation_id: conversation.id,
                    version: next,
                    plan: draft.plan.clone(),
                    plan_digest: draft.plan_digest.as_str(),
                    manifest_digest: draft.manifest_digest.as_str(),
                    brief_digest: draft.brief_digest.as_str(),
                })
                .await?;
                next
            }
            None => conversation.draft_version,
        };
        update!(conversation {
            version,
            state: turn.state,
            author_turns: conversation.author_turns + 1,
            draft_version,
        })
        .await?;
        Ok(conversation)
    }))
    .await?;
    view(principal, &conversation).await
}

/// A conversation as the host relay reads it: its base (with the plan of a Studio-published base),
/// pins, the installation now, turns and last draft.
async fn view(principal: &Principal, conversation: &StudioConversation) -> laravel::Result<Value> {
    let feature = Feature::find(conversation.feature_id).await?.or_not_found()?;
    let base = studio_base::view(conversation, &feature).await?;
    let installed = studio_base::installed_view(principal.environment_id, principal.tenant_id, &feature).await?;
    let turns = StudioConversationTurn::query()
        .filter(StudioConversationTurn::conversation_id.eq(conversation.id))
        .order_by(StudioConversationTurn::seq.asc())
        .get()
        .await?;
    let draft = if conversation.draft_version > 0 {
        StudioConversationDraft::query()
            .filter(
                StudioConversationDraft::conversation_id.eq(conversation.id)
                    & StudioConversationDraft::version.eq(conversation.draft_version),
            )
            .first()
            .await?
    } else {
        None
    };
    let candidates = studio_candidate_status::for_conversation(conversation).await?;
    Ok(json!({
        "id": conversation.id,
        "tenant": principal.tenant_external_id,
        "feature": feature.slug,
        "version": conversation.version,
        "state": conversation.state,
        "base": base,
        "installed": installed,
        "pins": { "catalog": conversation.catalog_digest, "contract": conversation.contract_digest },
        "authorTurns": conversation.author_turns,
        "maxAuthorTurns": MAX_AUTHOR_TURNS,
        "turns": turns.iter().map(|turn| json!({
            "seq": turn.seq,
            "author": turn.author,
            "kind": turn.kind,
            "body": turn.body,
            "version": turn.conversation_version,
        })).collect::<Vec<_>>(),
        "draft": draft.map(|draft| json!({
            "version": draft.version,
            "plan": draft.plan,
            "planDigest": draft.plan_digest,
            "manifestDigest": draft.manifest_digest,
            "briefDigest": draft.brief_digest,
        })),
        "candidates": candidates,
    }))
}
