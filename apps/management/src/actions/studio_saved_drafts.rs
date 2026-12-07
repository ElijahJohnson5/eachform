//! The tenant's saved Studio drafts waiting to be published (D8, DF-8d): every conversation of the
//! principal's tenant with a saved draft that still refines what the tenant runs (its base is
//! still installed; a new feature's is still unpublished). The host relay lists them for anyone
//! who may draft or publish, so a publisher can open, check and publish a draft an engineer saved.
//! Who saved a draft is said only as "you" or not: the control plane keeps actors as hashes.

use serde_json::{Value, json};

use crate::actions::publication_requests::tenant_actor;
use crate::actions::studio::Principal;
use crate::actions::studio_conversations::{MAX_CONVERSATIONS_PER_TENANT, ever_installed, installed};
use crate::models::{Feature, StudioConversation, StudioConversationDraft};

/// Whether `conversation` still refines what the tenant runs.
async fn current(principal: &Principal, conversation: &StudioConversation, feature: &Feature) -> laravel::Result<bool> {
    Ok(match &conversation.base_artifact_digest {
        Some(base) => installed(principal, feature)
            .await?
            .is_some_and(|artifact| &artifact.digest == base),
        None => !ever_installed(principal, feature).await?,
    })
}

/// `GET /api/v1/studio/conversations`: the drafts, newest saved first.
pub async fn index(principal: &Principal) -> laravel::Result<Value> {
    let conversations = StudioConversation::query()
        .filter(
            StudioConversation::environment_id.eq(principal.environment_id)
                & StudioConversation::tenant_id.eq(principal.tenant_id)
                & StudioConversation::draft_version.gt(0_i64),
        )
        .limit(MAX_CONVERSATIONS_PER_TENANT)
        .get()
        .await?;
    let actor = tenant_actor(principal).id;
    let mut drafts = Vec::new();
    for conversation in conversations {
        let Some(feature) = Feature::find(conversation.feature_id).await? else {
            continue;
        };
        if !current(principal, &conversation, &feature).await? {
            continue;
        }
        let draft = StudioConversationDraft::query()
            .filter(
                StudioConversationDraft::conversation_id.eq(conversation.id)
                    & StudioConversationDraft::version.eq(conversation.draft_version),
            )
            .first()
            .await?;
        let Some(draft) = draft else { continue };
        drafts.push((
            draft.created_at,
            json!({
                "conversation": conversation.id,
                "feature": feature.slug,
                "name": feature.display_name,
                "draftVersion": draft.version,
                "savedAt": draft.created_at,
                "yours": conversation.tenant_actor_id == actor,
            }),
        ));
    }
    drafts.sort_by_key(|(saved, _)| std::cmp::Reverse(*saved));
    Ok(json!({
        "tenant": principal.tenant_external_id,
        "drafts": drafts.into_iter().map(|(_, draft)| draft).collect::<Vec<_>>(),
    }))
}
