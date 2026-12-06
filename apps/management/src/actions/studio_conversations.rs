//! Studio authoring conversations (ADR-0023): a tenant admin refines an installed feature with
//! Studio. The host's authoring engine proposes and checks drafts; the control plane keeps the
//! conversation in the tenant's scope, pins it to the installed base revision and the catalog and
//! contract digests, bounds it, and saves each turn with compare-and-set on the conversation
//! version and the installed base. A draft is only a proposal: nothing here builds, signs,
//! installs or publishes it. A base the tenant published from an earlier conversation is
//! refined from its recorded, checked lineage (ADR-0025, `studio_base.rs`). A tenant can also
//! start something new (ADR-0033): the conversation allocates a feature the tenant owns and has
//! no base; its first publication creates the installation, and later conversations refine that.

use laravel::db;
use laravel::model::{create, update};
use laravel::str::Uuid;
use serde::Deserialize;
use serde_json::{Value, json};

use crate::actions::publication_requests::{lock_scope, tenant_actor};
use crate::actions::studio::Principal;
use crate::actions::studio_conversation_input::{self as input, TurnReply};
use crate::actions::studio_turns::{self, Admission, TurnFacts};
use crate::actions::{studio_base, studio_candidate_status, studio_features, studio_supply};
use crate::models::{
    Artifact, ConversationState, DesiredState, Feature, Installation, StudioConversation, StudioConversationDraft,
    StudioConversationTurn, TurnKind,
};
use crate::support::digest;
use crate::support::errors::{OrNotFound, Refusal};

pub const MAX_START_BYTES: usize = 1024;
/// A turn with its draft plan (64 KiB), its batches and the batches that undo it.
pub const MAX_TURN_BYTES: usize = 384 * 1024;
/// Administrator requests one conversation takes.
pub const MAX_AUTHOR_TURNS: i64 = 20;
/// Conversations one tenant keeps (each new feature starts one, so this bounds those too).
pub const MAX_CONVERSATIONS_PER_TENANT: u64 = 50;

/// `POST /api/v1/studio/conversations`: refine `feature`, or `start: "blank"` (optionally `name`d).
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Start {
    #[serde(default)]
    pub feature: Option<String>,
    #[serde(default)]
    pub start: Option<StartKind>,
    #[serde(default)]
    pub name: Option<String>,
    pub catalog_digest: String,
    pub contract_digest: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum StartKind {
    /// A new feature the tenant owns, with no base revision.
    Blank,
}

/// `POST /api/v1/studio/conversations/{id}/turns`: one turn the host's engine produced. With a
/// `turnId` (E3-b) the save is idempotent, and `turn` says what it applied and how to undo it; a
/// direct edit or undo has no `message` and the reply kind `edit`.
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Turn {
    pub expected_version: i64,
    /// The base the engine read; `null` for a conversation without one.
    pub base_artifact_digest: Option<String>,
    pub state: ConversationState,
    #[serde(default)]
    pub message: Option<input::Message>,
    pub reply: TurnReply,
    pub draft: Option<input::Draft>,
    #[serde(default)]
    pub turn_id: Option<Uuid>,
    #[serde(default)]
    pub turn: Option<TurnFacts>,
}

impl Turn {
    fn is_edit(&self) -> bool {
        self.turn.as_ref().is_some_and(|facts| facts.kind == TurnKind::Edit)
    }
}

/// The tenant's enabled installation of a feature, with its artifact.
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

/// Whether the tenant has any installation of the feature (enabled or turned off).
pub(crate) async fn ever_installed(principal: &Principal, feature: &Feature) -> laravel::Result<bool> {
    Ok(Installation::query()
        .filter(
            Installation::environment_id.eq(principal.environment_id)
                & Installation::tenant_id.eq(principal.tenant_id)
                & Installation::feature_id.eq(feature.id),
        )
        .first()
        .await?
        .is_some())
}

/// The tenant may keep one more conversation.
async fn require_room(principal: &Principal) -> laravel::Result<()> {
    let kept = StudioConversation::query()
        .filter(
            StudioConversation::environment_id.eq(principal.environment_id)
                & StudioConversation::tenant_id.eq(principal.tenant_id),
        )
        .count()
        .await?;
    if kept >= MAX_CONVERSATIONS_PER_TENANT {
        return Err(Refusal::plain(
            "conversation_limit",
            format!("Your organization has reached its limit of {MAX_CONVERSATIONS_PER_TENANT} Studio conversations."),
        ));
    }
    Ok(())
}

/// Starts refining the tenant's installed revision of a feature, continuing a tenant's own feature
/// that was never published, or something new.
pub async fn start(principal: &Principal, start: Start) -> laravel::Result<Value> {
    digest::require_digest(&start.catalog_digest)?;
    digest::require_digest(&start.contract_digest)?;
    let blank = match (&start.start, &start.feature, &start.name) {
        (Some(StartKind::Blank), None, _) => true,
        (None, Some(_), None) => false,
        _ => {
            return Err(Refusal::plain(
                "invalid_start",
                "Start a conversation on a feature, or start something new.",
            ));
        }
    };
    let conversation = Box::pin(db::transaction(async |_| {
        let (_, tenant) = lock_scope(principal).await?;
        let feature = match start.feature.as_deref() {
            Some(slug) if !blank => studio_features::in_scope(principal, slug).await?,
            _ => {
                require_fresh_contract(principal, &start)?;
                require_room(principal).await?;
                studio_features::allocate(principal, start.name.as_deref()).await?
            }
        };
        require_fresh_contract(principal, &start)?;
        let base = installed(principal, &feature).await?;
        let ever = base.is_some() || ever_installed(principal, &feature).await?;
        if base.is_none() && ever {
            // Turned off (ADR-0042): a draft refines what the team runs, so it is turned on first.
            return Err(Refusal::plain(
                "not_installed",
                format!(
                    "\u{201c}{}\u{201d} is turned off for your organization. Turn it on again to change it.",
                    studio_base::feature_label(&feature)
                ),
            ));
        }
        if base.is_none() && !feature.is_tenant_made() {
            return Err(Refusal::plain(
                "not_installed",
                format!(
                    "{} is not installed for your organization, so Studio has nothing to refine.",
                    studio_base::feature_label(&feature)
                ),
            ));
        }
        require_room(principal).await?;
        let Some(base) = base else {
            // A tenant's own feature that was never published continues from nothing.
            return create!(StudioConversation {
                id: laravel::str::uuid7(),
                environment_id: principal.environment_id,
                tenant_id: tenant.id,
                feature_id: feature.id,
                catalog_digest: start.catalog_digest.as_str(),
                contract_digest: start.contract_digest.as_str(),
                tenant_actor_id: tenant_actor(principal).id.as_str(),
                version: 0_i64,
                state: ConversationState::Open,
                author_turns: 0_i64,
                draft_version: 0_i64,
            })
            .await;
        };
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
            base_artifact_id: Some(base.id),
            base_version: Some(base.version.clone()),
            base_artifact_digest: Some(base.digest.clone()),
            base_manifest_digest: Some(manifest_digest),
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

fn require_fresh_contract(principal: &Principal, start: &Start) -> laravel::Result<()> {
    if principal.contract_digest.as_deref() == Some(start.contract_digest.as_str()) {
        return Ok(());
    }
    Err(Refusal::plain(
        "stale_contract",
        "FieldOps changed what it offers features since Studio loaded. Reload Studio and start again.",
    ))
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
/// them (for a conversation without a base: the feature was published meanwhile), the
/// conversation is out of requests, or the draft does not match the conversation's pins. A turn
/// id already saved answers with the conversation as it is (a retried save stores nothing);
/// a stopped or expired turn is refused.
pub async fn record(principal: &Principal, id: Uuid, turn: Turn) -> laravel::Result<Value> {
    if let Some(base) = &turn.base_artifact_digest {
        digest::require_digest(base)?;
    }
    let conversation = Box::pin(db::transaction(async |_| {
        lock_scope(principal).await?;
        let tenant_id = principal.tenant_id;
        db::query!("SELECT id FROM studio_conversations WHERE id = {id} AND tenant_id = {tenant_id} FOR UPDATE")
            .select_one()
            .await?
            .or_not_found()?;
        let mut conversation = in_scope(principal, id).await?;
        let running = match studio_turns::admit(&conversation, turn.turn_id).await? {
            Admission::AlreadySaved => return Ok(conversation),
            Admission::Store(running) => running,
        };
        let feature = Feature::find(conversation.feature_id).await?.or_not_found()?;
        let current = installed(principal, &feature).await?;
        let current_digest = current.as_ref().map(|artifact| artifact.digest.clone());
        let moved = match &conversation.base_artifact_digest {
            Some(_) => current_digest != conversation.base_artifact_digest,
            None => ever_installed(principal, &feature).await?,
        };
        if moved || turn.base_artifact_digest != conversation.base_artifact_digest {
            return Err(studio_base::stale(
                principal,
                &feature,
                &conversation,
                ("this conversation started", "Nothing was changed"),
                json!({ "current": current_digest }),
            )
            .await);
        }
        studio_base::recorded(&conversation, &feature).await?;
        if turn.expected_version != conversation.version {
            return Err(Refusal::with(
                "stale_draft",
                "This conversation changed in another window. Nothing was changed; reload it and send your request again.",
                json!({ "version": conversation.version }),
            ));
        }
        let edit = turn.is_edit();
        if !edit && conversation.author_turns >= MAX_AUTHOR_TURNS {
            return Err(Refusal::plain(
                "turn_limit",
                format!("This conversation has reached its limit of {MAX_AUTHOR_TURNS} requests. Start a new conversation to continue."),
            ));
        }
        input::check(&turn, &feature.slug, &conversation.catalog_digest, &conversation.contract_digest)?;
        if let Some(undone) = turn.turn.as_ref().and_then(|facts| facts.undoes)
            && !studio_turns::undoable(&conversation, undone).await?
        {
            return Err(Refusal::plain("invalid_draft", "That change can't be undone."));
        }

        let version = conversation.version + 1;
        let seq = conversation.version * 2;
        match &turn.message {
            Some(message) => {
                create!(StudioConversationTurn {
                    conversation_id: conversation.id,
                    seq,
                    author: "admin",
                    kind: "message",
                    body: json!({ "text": message.text }),
                    conversation_version: version,
                    turn_id: turn.turn_id,
                })
                .await?;
                create!(StudioConversationTurn {
                    conversation_id: conversation.id,
                    seq: seq + 1,
                    author: "studio",
                    kind: turn.reply.kind.as_str(),
                    body: turn.reply.body.clone(),
                    conversation_version: version,
                    turn_id: turn.turn_id,
                })
                .await?;
            }
            // A direct edit or undo: the administrator's own change, one message.
            None => {
                create!(StudioConversationTurn {
                    conversation_id: conversation.id,
                    seq,
                    author: "admin",
                    kind: "edit",
                    body: turn.reply.body.clone(),
                    conversation_version: version,
                    turn_id: turn.turn_id,
                })
                .await?;
            }
        }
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
        if let (Some(turn_id), Some(facts)) = (turn.turn_id, &turn.turn) {
            let stored = turn.draft.is_some().then_some(draft_version);
            studio_turns::saved(&conversation, turn_id, running, facts, version, stored).await?;
        }
        update!(conversation {
            version,
            state: turn.state,
            author_turns: conversation.author_turns + i64::from(!edit),
            draft_version,
        })
        .await?;
        Ok(conversation)
    }))
    .await?;
    view(principal, &conversation).await
}

/// A conversation as the host relay reads it: its base (with the plan of a Studio-published base,
/// or of a provider base offered with its plan; `null` for a new feature), pins, the installation
/// now, the feature's preview fixtures, turns and last draft.
async fn view(principal: &Principal, conversation: &StudioConversation) -> laravel::Result<Value> {
    let feature = Feature::find(conversation.feature_id).await?.or_not_found()?;
    let base = studio_base::view(conversation, &feature).await?;
    let installed = studio_base::installed_view(principal.environment_id, principal.tenant_id, &feature).await?;
    let fixtures = studio_supply::fixtures(conversation, &feature).await?;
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
        "name": feature.display_name,
        "owner": if feature.owner_tenant_id.is_some() { "tenant" } else { "provider" },
        "start": if conversation.base_artifact_id.is_some() { "installed" } else { "blank" },
        "version": conversation.version,
        "state": conversation.state,
        "base": base,
        "installed": installed,
        "fixtures": fixtures,
        "pins": { "catalog": conversation.catalog_digest, "contract": conversation.contract_digest },
        "authorTurns": conversation.author_turns,
        "maxAuthorTurns": MAX_AUTHOR_TURNS,
        "turns": turns.iter().map(|turn| json!({
            "seq": turn.seq,
            "author": turn.author,
            "kind": turn.kind,
            "body": turn.body,
            "version": turn.conversation_version,
            "turnId": turn.turn_id,
        })).collect::<Vec<_>>(),
        "history": studio_turns::history(conversation).await?,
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
