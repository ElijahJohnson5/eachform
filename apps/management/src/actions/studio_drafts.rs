//! The single repository-controlled fixture offered to each eligible Studio tenant.

use std::collections::BTreeMap;

use eachform_protocol::SourceBundle;
use eachform_protocol::encoding::base64_encode;
use laravel::db;
use laravel::model::create;
use laravel::str::{self, Uuid};
use serde::Serialize;
use serde_json::json;

use crate::actions::access::{Actor, Trace};
use crate::actions::studio::Principal;
use crate::actions::{audit, drafts};
use crate::models::{Feature, FeatureDraft};
use crate::support::errors::OrNotFound;
use crate::support::{blobs, digest, json};

const FIXTURE: &str = "starter";

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DraftView {
    pub feature_id: Uuid,
    pub draft_id: Uuid,
    pub slug: String,
    pub revision: i64,
    pub source_digest: String,
}

pub async fn save(principal: &Principal, trace: &Trace) -> laravel::Result<(DraftView, bool)> {
    let Principal {
        application_id,
        environment_id,
        tenant_id,
        ..
    } = *principal;

    Box::pin(db::transaction(async |_| {
        // Serialize fixture creation and retries for this tenant without blocking other owners.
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

        let feature = Feature::query().filter(fixture_scope(principal)).first().await?;
        if let Some(feature) = feature {
            let draft = FeatureDraft::query()
                .filter(FeatureDraft::feature_id.eq(feature.id) & FeatureDraft::revision.eq(1))
                .first()
                .await?
                .or_not_found()?;
            return Ok((view(feature, draft), false));
        }

        let slug = format!("{}{}", Feature::STUDIO_SLUG_PREFIX, str::uuid7().simple());
        let (bytes, file_bytes) = fixture_source(&slug)?;
        let source_digest = blobs::put(&bytes).await?;

        let feature = create!(Feature {
            application_id,
            slug,
            owner_environment_id: Some(environment_id),
            owner_tenant_id: Some(tenant_id),
            studio_fixture_key: Some(FIXTURE.to_owned()),
        })
        .await?;
        let draft = create!(FeatureDraft {
            feature_id: feature.id,
            revision: 1,
            source_digest,
            file_count: 1,
            source_size: i64::try_from(file_bytes)?,
            tenant_actor_id: Some(principal.actor_id.clone()),
        })
        .await?;
        audit::record(
            &Actor {
                kind: "tenant_actor",
                id: digest::secret_hash(&format!("{tenant_id}:{}", principal.actor_id)),
            },
            trace,
            audit::Change {
                action: "studio.draft.created",
                subject_type: "feature_draft",
                subject_id: draft.id.to_string(),
                organization_id: Some(principal.organization_id),
                application_id: Some(application_id),
                environment_id: Some(environment_id),
                current: Some(json!({ "revision": draft.revision, "origin": "studio_fixture" })),
                ..Default::default()
            },
        )
        .await?;
        Ok((view(feature, draft), true))
    }))
    .await
}

pub async fn show(principal: &Principal, id: Uuid) -> laravel::Result<DraftView> {
    let features = Feature::query()
        .filter(fixture_scope(principal))
        .select_column(Feature::id);
    let draft = FeatureDraft::query()
        .filter(FeatureDraft::id.eq(id) & FeatureDraft::feature_id.is_in(features) & FeatureDraft::revision.eq(1))
        .first()
        .await?
        .or_not_found()?;
    let feature = Feature::query()
        .filter(fixture_scope(principal) & Feature::id.eq(draft.feature_id))
        .first()
        .await?
        .or_not_found()?;
    Ok(view(feature, draft))
}

fn fixture_scope(principal: &Principal) -> laravel::db::Condition {
    Feature::application_id.eq(principal.application_id)
        & Feature::owner_environment_id.eq(principal.environment_id)
        & Feature::owner_tenant_id.eq(principal.tenant_id)
        & Feature::studio_fixture_key.eq(FIXTURE)
}

fn fixture_source(slug: &str) -> laravel::Result<(Vec<u8>, usize)> {
    let manifest = digest::canonical(&json!({
        "protocol": 1,
        "id": slug,
        "version": "1.0.0",
        "description": "Eachform Studio starter fixture",
        "requires": { "slots": {}, "resources": {}, "actions": {}, "hooks": {}, "components": {} },
        "permissions": [],
        "ui": {},
        "logic": {}
    }))?;
    let files = BTreeMap::from([("feature.json".to_owned(), base64_encode(&manifest))]);
    let bytes = digest::canonical(&SourceBundle {
        protocol: 1,
        feature: slug.to_owned(),
        files,
    })?;
    let _: SourceBundle = json::document(&bytes, drafts::MAX_BUNDLE_BODY_BYTES)?;
    Ok((bytes, manifest.len()))
}

fn view(feature: Feature, draft: FeatureDraft) -> DraftView {
    DraftView {
        feature_id: feature.id,
        draft_id: draft.id,
        slug: feature.slug,
        revision: draft.revision,
        source_digest: draft.source_digest,
    }
}
