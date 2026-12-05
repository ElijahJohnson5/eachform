//! What the control plane hands the host's authoring engine with a conversation (ADR-0030), so a
//! host does not have to list provider plans and preview fixtures itself:
//!
//! - **preview fixtures** of the conversation's feature: the draft build's fixtures for a base the
//!   tenant published from Studio; the offer's fixtures for a provider base; for a tenant's new
//!   feature, the provider's sample people, page context and resource outputs from its current
//!   offers (already checked against the contract when offered), with no records;
//! - **the provider plan** of a provider base, when the provider offered that revision with the
//!   plan it was built from. The engine trusts it only after re-lowering it to the installed
//!   manifest digest; the control plane cannot lower (ADR-0017).
//!
//! Supplied data is synthetic and provider-authored: no records, sessions or tokens.

use std::collections::BTreeMap;

use serde_json::{Map, Value, json};

use crate::actions::studio_offers::{PreviewFixtures, Sample};
use crate::models::{Feature, StudioCandidate, StudioConversation, StudioOffer};
use crate::support::blobs;

const MAX_PAGE_CONTEXT: usize = 8;
const MAX_SAMPLES: usize = 8;

/// The provider offer of the conversation's base artifact in its environment, if any.
async fn base_offer(conversation: &StudioConversation) -> laravel::Result<Option<StudioOffer>> {
    let Some(artifact) = conversation.base_artifact_id else {
        return Ok(None);
    };
    StudioOffer::query()
        .filter(
            StudioOffer::environment_id.eq(conversation.environment_id)
                & StudioOffer::artifact_id.eq(artifact)
                & StudioOffer::tenant_id.is_null(),
        )
        .order_by(StudioOffer::created_at.desc())
        .first()
        .await
}

/// The preview fixtures for the conversation's feature, or `null` when there are none.
pub async fn fixtures(conversation: &StudioConversation, feature: &Feature) -> laravel::Result<Value> {
    if let Some(id) = conversation.base_candidate_id
        && let Some(candidate) = StudioCandidate::find(id).await?
    {
        return blobs::get_json(&candidate.fixtures_digest).await;
    }
    if conversation.base_artifact_id.is_some() {
        let offer = match base_offer(conversation).await? {
            Some(offer) => Some(offer),
            None => {
                StudioOffer::query()
                    .filter(
                        StudioOffer::environment_id.eq(conversation.environment_id)
                            & StudioOffer::feature_id.eq(feature.id)
                            & StudioOffer::tenant_id.is_null(),
                    )
                    .order_by(StudioOffer::created_at.desc())
                    .first()
                    .await?
            }
        };
        return match offer {
            Some(offer) => blobs::get_json(&offer.fixtures_digest).await,
            None => Ok(Value::Null),
        };
    }
    new_feature_fixtures(conversation, feature).await
}

/// Sample people, page context and resource outputs from the provider's current offers in the
/// environment, for a feature that has no fixtures of its own; no records.
async fn new_feature_fixtures(conversation: &StudioConversation, feature: &Feature) -> laravel::Result<Value> {
    let offers = StudioOffer::query()
        .filter(
            StudioOffer::environment_id.eq(conversation.environment_id)
                & StudioOffer::tenant_id.is_null()
                & StudioOffer::superseded_at.is_null(),
        )
        .order_by(StudioOffer::created_at.asc())
        .get()
        .await?;
    let mut page_context = BTreeMap::new();
    let mut resources = Map::new();
    let mut samples: Vec<Sample> = Vec::new();
    for offer in offers {
        let fixtures: PreviewFixtures = serde_json::from_value(blobs::get_json(&offer.fixtures_digest).await?)?;
        for (key, value) in fixtures.page_context {
            if page_context.len() < MAX_PAGE_CONTEXT || page_context.contains_key(&key) {
                page_context.insert(key, value);
            }
        }
        for (name, output) in fixtures.resources {
            resources.insert(name, output);
        }
        for sample in fixtures.samples {
            if samples.len() < MAX_SAMPLES && !samples.iter().any(|known| known.id == sample.id) {
                samples.push(sample);
            }
        }
    }
    if samples.is_empty() {
        return Ok(Value::Null);
    }
    Ok(json!(PreviewFixtures {
        fixtures: 1,
        feature: feature.slug.clone(),
        description: Some("Sample people and page context for a new feature. It has no records yet.".to_owned()),
        page_context,
        resources,
        records: BTreeMap::new(),
        samples,
    }))
}

/// The plan the provider offered the conversation's provider base with, or `null`.
pub async fn provider_plan(conversation: &StudioConversation) -> laravel::Result<Value> {
    if conversation.base_candidate_id.is_some() {
        return Ok(Value::Null);
    }
    match base_offer(conversation).await?.and_then(|offer| offer.plan_digest) {
        Some(digest) => blobs::get_json(&digest).await,
        None => Ok(Value::Null),
    }
}
