//! Feature drafts: each pushed source bundle (contracts §2) becomes an immutable revision.

use std::collections::BTreeMap;

use eachform_protocol::SourceBundle;
use eachform_protocol::encoding::base64_decode;
use laravel::db;
use laravel::model::create;
use serde_json::json;

use crate::actions::access::{Member, Trace};
use crate::actions::audit;
use crate::models::{Ability, Feature, FeatureDraft, HostApplication};
use crate::support::errors::{OrNotFound, RegistryError};
use crate::support::{blobs, digest, json, paths};

pub const MAX_FILES: usize = 64;
pub const MAX_PATH_DEPTH: usize = eachform_protocol::MAX_PATH_SEGMENTS;
pub const SOURCE_EXTENSIONS: &[&str] = &[".json", ".ts", ".md"];
/// The route's body cap. The `source-bundle` document's own limit (1.5 MiB: base64 of the
/// protocol's 1 MiB of files plus framing) applies inside it.
pub const MAX_BUNDLE_BODY_BYTES: usize = 2 * 1024 * 1024;

/// Pushes a source bundle as the feature's next revision. Identical source returns the
/// existing revision (`created == false`). The feature is created on its first push.
pub async fn push(
    member: &Member,
    trace: &Trace,
    app: &str,
    feature_slug: &str,
    bytes: &[u8],
) -> laravel::Result<(FeatureDraft, bool)> {
    member.authorize(Ability::PushDrafts)?;
    let application = member.application(app).await?;
    if !Feature::is_valid_slug(feature_slug) {
        return Err(RegistryError::Missing("feature").into());
    }
    let existing_feature = find_feature(&application, feature_slug).await?;
    if existing_feature.is_none() && Feature::is_studio_slug(feature_slug) {
        return Err(RegistryError::Missing("feature").into());
    }

    let bundle: SourceBundle = json::document(bytes, MAX_BUNDLE_BODY_BYTES)?;
    let total = validate(&bundle, feature_slug)?;

    let canonical = digest::canonical(&bundle)?;
    let source_digest = digest::of_bytes(&canonical);

    let feature = match existing_feature {
        Some(feature) => feature,
        None => create_feature(&application, feature_slug).await?,
    };
    if let Some(existing) = find(&feature, &source_digest).await? {
        return Ok((existing, false));
    }

    blobs::put_expected(&source_digest, &canonical).await?;

    let created = db::transaction(async |_| {
        let feature_id = feature.id;
        db::query!("SELECT id FROM features WHERE id = {feature_id} FOR UPDATE")
            .select_one()
            .await?;
        let revision = FeatureDraft::query()
            .filter(FeatureDraft::feature_id.eq(feature.id))
            .max(FeatureDraft::revision)
            .await?
            .unwrap_or(0)
            + 1;

        let draft = create!(FeatureDraft {
            feature_id: feature.id,
            revision,
            source_digest: source_digest.as_str(),
            file_count: i32::try_from(bundle.files.len())?,
            source_size: i64::try_from(total)?,
            author_id: Some(member.user_id),
        })
        .await?;

        audit::record(
            &member.actor(),
            trace,
            audit::Change {
                action: "draft.pushed",
                subject_type: "feature_draft",
                subject_id: draft.id.to_string(),
                organization_id: Some(member.organization_id),
                application_id: Some(application.id),
                current: Some(json!({
                    "feature": feature.slug,
                    "revision": draft.revision,
                    "sourceDigest": draft.source_digest,
                })),
                ..Default::default()
            },
        )
        .await?;

        Ok(draft)
    })
    .await;

    match created {
        Ok(draft) => Ok((draft, true)),
        Err(error) if db::is_unique_violation(&error) => {
            Ok((find(&feature, &source_digest).await?.or_not_found()?, false))
        }
        Err(error) => Err(error),
    }
}

/// The source bundle of a draft, as stored.
pub async fn source(draft: &FeatureDraft) -> laravel::Result<serde_json::Value> {
    if draft.tenant_actor_id.is_some() {
        return Err(RegistryError::not_found());
    }
    blobs::get_json(&draft.source_digest).await
}

pub async fn find_feature(application: &HostApplication, slug: &str) -> laravel::Result<Option<Feature>> {
    Feature::query()
        .filter(
            Feature::application_id.eq(application.id) & Feature::slug.eq(slug) & Feature::owner_tenant_id.is_null(),
        )
        .first()
        .await
}

async fn find(feature: &Feature, source_digest: &str) -> laravel::Result<Option<FeatureDraft>> {
    FeatureDraft::query()
        .filter(FeatureDraft::feature_id.eq(feature.id) & FeatureDraft::source_digest.eq(source_digest))
        .first()
        .await
}

async fn create_feature(application: &HostApplication, slug: &str) -> laravel::Result<Feature> {
    let created = db::transaction(async |_| {
        create!(Feature {
            application_id: application.id,
            slug,
        })
        .await
    })
    .await;
    match created {
        Err(error) if db::is_unique_violation(&error) => find_feature(application, slug).await?.or_not_found(),
        result => result,
    }
}

/// The management rules on top of the protocol's `source-bundle` checks (paths, base64, UTF-8,
/// per-file and total sizes, `feature.json`): the bundle names the feature in the path, has at
/// most [`MAX_FILES`] files, and only source extensions. Returns the decoded size.
pub fn validate(bundle: &SourceBundle, feature_slug: &str) -> laravel::Result<usize> {
    if bundle.feature != feature_slug {
        return Err(RegistryError::invalid(
            "The bundle's feature must match the feature in the path.",
        ));
    }
    if bundle.files.len() > MAX_FILES {
        return Err(RegistryError::invalid(format!("A bundle has 1 to {MAX_FILES} files.")));
    }
    let mut total = 0;
    for path in bundle.files.keys() {
        if !paths::is_bundle_path(path, MAX_PATH_DEPTH, SOURCE_EXTENSIONS) {
            return Err(RegistryError::invalid(format!("Invalid file path: {path:.80}")));
        }
        total += bundle.file(path).map_or(0, |bytes| bytes.len());
    }
    Ok(total)
}

/// An application's features, by slug.
pub async fn features(application: &HostApplication) -> laravel::Result<Vec<Feature>> {
    Feature::query()
        .filter(Feature::application_id.eq(application.id) & Feature::owner_tenant_id.is_null())
        .order_by(Feature::slug.asc())
        .get()
        .await
}

/// What the Console lists: the provider's features and the features tenants made in Studio
/// (ADR-0033), by slug. M1 fixture features stay hidden.
pub async fn console_features(application: &HostApplication) -> laravel::Result<Vec<Feature>> {
    Feature::query()
        .filter(
            Feature::application_id.eq(application.id)
                & (Feature::owner_tenant_id.is_null() | Feature::studio_fixture_key.is_null()),
        )
        .order_by(Feature::slug.asc())
        .get()
        .await
}

/// One feature the Console shows: the provider's, or one a tenant made in Studio.
pub async fn find_console_feature(application: &HostApplication, slug: &str) -> laravel::Result<Option<Feature>> {
    Feature::query()
        .filter(
            Feature::application_id.eq(application.id)
                & Feature::slug.eq(slug)
                & (Feature::owner_tenant_id.is_null() | Feature::studio_fixture_key.is_null()),
        )
        .first()
        .await
}

/// A feature's draft revisions, newest first.
pub async fn list(feature: &Feature) -> laravel::Result<Vec<FeatureDraft>> {
    FeatureDraft::query()
        .filter(FeatureDraft::feature_id.eq(feature.id) & FeatureDraft::tenant_actor_id.is_null())
        .order_by(FeatureDraft::revision.desc())
        .get()
        .await
}

/// One revision of a feature.
pub async fn revision(feature: &Feature, revision: i64) -> laravel::Result<Option<FeatureDraft>> {
    FeatureDraft::query()
        .filter(
            FeatureDraft::feature_id.eq(feature.id)
                & FeatureDraft::revision.eq(revision)
                & FeatureDraft::tenant_actor_id.is_null(),
        )
        .first()
        .await
}

/// A draft's files as text, by path. `push` accepted only UTF-8 files, so every file decodes.
pub async fn files(draft: &FeatureDraft) -> laravel::Result<BTreeMap<String, String>> {
    let bundle: SourceBundle = json::from_value(source(draft).await?)?;
    bundle
        .files
        .into_iter()
        .map(|(path, encoded)| {
            let bytes = base64_decode(&encoded)
                .ok_or_else(|| laravel::Error::msg(format!("draft {}: {path} is not base64", draft.id)))?;
            let text = String::from_utf8(bytes)
                .map_err(|_| laravel::Error::msg(format!("draft {}: {path} is not UTF-8", draft.id)))?;
            Ok((path, text))
        })
        .collect()
}
