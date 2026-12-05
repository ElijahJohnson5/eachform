//! Building a saved Studio draft for review (ADR-0024). The host's authoring engine re-checks the
//! exact saved draft against the current catalog and contract and lowers it with the plan builder
//! (the control plane never compiles a plan); the control plane then pins everything the build
//! is made from and queues a build of the provider feature that is scoped to the requesting
//! tenant: the declarative source must carry the draft's own manifest digest, the conversation
//! must still be on that draft and on the installed base it started from, and the environment
//! must still run the contract (and the host the catalog) the draft was checked against.

use eachform_protocol::{Document, FeatureManifest, SourceBundle};
use laravel::db;
use laravel::model::create;
use laravel::str::Uuid;
use serde::Deserialize;
use serde_json::{Value, json};

use crate::actions::access::Trace;
use crate::actions::publication_requests::{lock_scope, tenant_actor};
use crate::actions::studio::Principal;
use crate::actions::studio_offers::PreviewFixtures;
use crate::actions::{audit, contracts, drafts, studio_base, studio_conversations, studio_turns};
use crate::config::registry::Registry;
use crate::models::{BuildRun, CandidateState, Feature, StudioCandidate, StudioConversation, StudioConversationDraft};
use crate::support::errors::{OrNotFound, Refusal};
use crate::support::{blobs, digest, json};

/// The route's body cap: a declarative bundle (as a draft push) plus the preview fixtures.
pub const MAX_BODY_BYTES: usize = drafts::MAX_BUNDLE_BODY_BYTES + 128 * 1024;
/// Builds one conversation may request.
pub const MAX_CANDIDATES_PER_CONVERSATION: u64 = 10;
const MANIFEST: &str = "manifest.json";

/// `POST /api/v1/studio/conversations/{id}/candidates`: the draft the admin chose and what the
/// host's engine built it into.
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CandidateAsk {
    pub draft_version: i64,
    pub plan_digest: String,
    pub manifest_digest: String,
    /// `null` for a draft of a new feature (no base).
    pub base_artifact_digest: Option<String>,
    pub catalog_digest: String,
    pub contract_digest: String,
    /// The lowered declarative bundle (`source-bundle`).
    pub source: Value,
    /// The feature's synthetic preview fixtures (`fixtures: 1`), checked against the build.
    pub fixtures: Value,
}

fn invalid(message: impl Into<String>) -> laravel::Error {
    Refusal::plain("invalid_candidate", message)
}

/// Checks the bundle is a declarative bundle of `feature` (no template, no guard source) and
/// returns its canonical bytes and its manifest's canonical digest.
fn declarative_source(source: &Value, feature: &str) -> laravel::Result<(Vec<u8>, String)> {
    let bytes = digest::canonical(source)?;
    let bundle: SourceBundle = json::document(&bytes, drafts::MAX_BUNDLE_BODY_BYTES)?;
    drafts::validate(&bundle, feature)?;
    if bundle
        .files
        .keys()
        .any(|path| path == "feature.json" || path.starts_with("hooks/"))
    {
        return Err(invalid("A Studio draft builds into a declarative bundle only."));
    }
    let manifest_bytes = bundle
        .file(MANIFEST)
        .ok_or_else(|| invalid("The bundle has no manifest.json."))?;
    let manifest_value = json::protocol_document(Document::FeatureManifest, &manifest_bytes)?;
    let manifest: FeatureManifest = json::from_value(manifest_value.clone())?;
    if !manifest.logic.is_empty() || manifest.id != feature {
        return Err(invalid(
            "A Studio draft builds into a declarative bundle of its feature.",
        ));
    }
    Ok((digest::canonical(&bundle)?, digest::of_json(&manifest_value)?))
}

/// Requests a build of one saved draft. A build of the same draft that is building or ready is
/// returned instead (`false`); a failed one may be requested again.
pub async fn request(
    principal: &Principal,
    trace: &Trace,
    conversation_id: Uuid,
    ask: CandidateAsk,
) -> laravel::Result<(StudioCandidate, bool)> {
    for value in [
        &ask.plan_digest,
        &ask.manifest_digest,
        &ask.catalog_digest,
        &ask.contract_digest,
    ] {
        digest::require_digest(value)?;
    }
    if let Some(base) = &ask.base_artifact_digest {
        digest::require_digest(base)?;
    }
    // Scope first: another tenant's conversation is not found before anything is read or stored.
    let conversation = studio_conversations::in_scope(principal, conversation_id).await?;
    let feature = Feature::find(conversation.feature_id).await?.or_not_found()?;
    let (source, source_manifest) = declarative_source(&ask.source, &feature.slug)?;
    let fixtures: PreviewFixtures = json::from_value(ask.fixtures.clone())?;
    if fixtures.fixtures != 1 || fixtures.feature != feature.slug {
        return Err(invalid(format!(
            "The preview fixtures are not {}'s (`fixtures: 1`).",
            feature.slug
        )));
    }
    let source_digest = digest::of_bytes(&source);
    blobs::put_expected(&source_digest, &source).await?;
    let fixtures_digest = blobs::put(&digest::canonical(&fixtures)?).await?;

    Box::pin(db::transaction(async |_| {
        let (environment, tenant) = lock_scope(principal).await?;
        let tenant_id = tenant.id;
        db::query!(
            "SELECT id FROM studio_conversations WHERE id = {conversation_id} AND tenant_id = {tenant_id} FOR UPDATE"
        )
        .select_one()
        .await?
        .or_not_found()?;
        let conversation = studio_conversations::in_scope(principal, conversation_id).await?;
        studio_turns::require_idle(&conversation).await?;
        let draft = current_draft(&conversation, &ask).await?;
        require_base(principal, &feature, &conversation, &ask).await?;
        let contract = contracts::active(&environment)
            .await?
            .filter(|active| active.digest == conversation.contract_digest && ask.contract_digest == active.digest)
            .ok_or_else(|| {
                Refusal::plain(
                    "stale_contract",
                    "FieldOps changed what features can use since this draft was written. Start a new conversation to continue.",
                )
            })?;
        if ask.catalog_digest != conversation.catalog_digest {
            return Err(Refusal::plain(
                "stale_catalog",
                "FieldOps changed its catalog since this draft was written. Start a new conversation to continue.",
            ));
        }
        if source_manifest != draft.manifest_digest {
            return Err(invalid("The bundle is not the draft's plan: its manifest digest differs."));
        }

        let existing = StudioCandidate::query()
            .filter(
                StudioCandidate::conversation_id.eq(conversation.id)
                    & StudioCandidate::draft_version.eq(draft.version)
                    & StudioCandidate::state.ne(CandidateState::Failed),
            )
            .first()
            .await?;
        if let Some(existing) = existing {
            return Ok((existing, false));
        }
        let requested = StudioCandidate::query()
            .filter(StudioCandidate::conversation_id.eq(conversation.id))
            .count()
            .await?;
        if requested >= MAX_CANDIDATES_PER_CONVERSATION {
            return Err(Refusal::plain(
                "candidate_limit",
                format!(
                    "This conversation has requested its limit of {MAX_CANDIDATES_PER_CONVERSATION} builds. Start a new conversation to continue."
                ),
            ));
        }

        let input_digest = digest::of_json(&json!({ "source": source_digest, "contract": contract.digest }))?;
        let run = create!(BuildRun {
            application_id: principal.application_id,
            environment_id: Some(environment.id),
            feature_id: Some(feature.id),
            contract_snapshot_id: Some(contract.id),
            input_digest: Some(input_digest.clone()),
            max_attempts: laravel::config().section::<Registry>().build_max_attempts,
            scope_tenant_id: Some(tenant.id),
            source_digest: Some(source_digest.clone()),
        })
        .await?;
        let candidate = create!(StudioCandidate {
            id: laravel::str::uuid7(),
            environment_id: environment.id,
            tenant_id: tenant.id,
            feature_id: feature.id,
            conversation_id: conversation.id,
            draft_version: draft.version,
            plan_digest: draft.plan_digest.as_str(),
            manifest_digest: draft.manifest_digest.as_str(),
            base_artifact_id: conversation.base_artifact_id,
            catalog_digest: conversation.catalog_digest.as_str(),
            contract_digest: contract.digest.as_str(),
            source_digest: source_digest.as_str(),
            fixtures_digest: fixtures_digest.as_str(),
            build_run_id: run.id,
            state: CandidateState::Building,
            tenant_actor_id: tenant_actor(principal).id.as_str(),
        })
        .await?;
        audit::record(
            &tenant_actor(principal),
            trace,
            audit::Change {
                action: "studio.candidate.requested",
                subject_type: "studio_candidate",
                subject_id: candidate.id.to_string(),
                organization_id: Some(principal.organization_id),
                application_id: Some(principal.application_id),
                environment_id: Some(environment.id),
                current: Some(json!({
                    "feature": feature.slug,
                    "conversation": conversation.id,
                    "draft": draft.version,
                    "plan": draft.plan_digest,
                    "manifest": draft.manifest_digest,
                    "source": source_digest,
                    "build": run.id,
                    "inputDigest": input_digest,
                })),
                ..Default::default()
            },
        )
        .await?;
        Ok((candidate, true))
    }))
    .await
}

/// The conversation's latest draft, which must be the one asked for.
async fn current_draft(
    conversation: &StudioConversation,
    ask: &CandidateAsk,
) -> laravel::Result<StudioConversationDraft> {
    if conversation.draft_version == 0 {
        return Err(Refusal::plain(
            "no_draft",
            "This conversation has no draft to build yet.",
        ));
    }
    let draft = StudioConversationDraft::query()
        .filter(
            StudioConversationDraft::conversation_id.eq(conversation.id)
                & StudioConversationDraft::version.eq(conversation.draft_version),
        )
        .first()
        .await?
        .or_not_found()?;
    if ask.draft_version != draft.version
        || ask.plan_digest != draft.plan_digest
        || ask.manifest_digest != draft.manifest_digest
    {
        return Err(Refusal::with(
            "stale_draft",
            format!(
                "The conversation's latest draft is draft {}, not the one you asked to build. Nothing was built; review the latest draft and build it.",
                draft.version
            ),
            json!({ "draftVersion": draft.version }),
        ));
    }
    Ok(draft)
}

/// The tenant's enabled installation must still be the conversation's base (with its lineage);
/// a new feature must still have no installation.
async fn require_base(
    principal: &Principal,
    feature: &Feature,
    conversation: &StudioConversation,
    ask: &CandidateAsk,
) -> laravel::Result<()> {
    let current = studio_conversations::installed(principal, feature).await?;
    let current_digest = current.map(|artifact| artifact.digest);
    let on_base = match &conversation.base_artifact_digest {
        Some(_) => current_digest == conversation.base_artifact_digest,
        None => !studio_conversations::ever_installed(principal, feature).await?,
    };
    if on_base && ask.base_artifact_digest == conversation.base_artifact_digest {
        // A Studio-published base must still have the lineage the conversation started from.
        studio_base::recorded(conversation, feature).await?;
        return Ok(());
    }
    Err(studio_base::stale(
        principal,
        feature,
        conversation,
        ("this draft was written", "Nothing was built"),
        json!({ "current": current_digest }),
    )
    .await)
}
