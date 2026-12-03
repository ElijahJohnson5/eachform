//! Feature drafts: each pushed source bundle (contracts §2) becomes an immutable revision.

use std::collections::BTreeMap;

use base64::Engine as _;
use base64::engine::general_purpose::STANDARD;
use laravel::db;
use laravel::model::create;
use serde::Deserialize;
use serde_json::json;

use crate::actions::access::{Member, Trace};
use crate::actions::audit;
use crate::models::{Ability, Feature, FeatureDraft, HostApplication};
use crate::support::errors::{OrNotFound, RegistryError};
use crate::support::{blobs, digest, json, paths};

pub const MAX_FILES: usize = 64;
pub const MAX_FILE_BYTES: usize = 256 * 1024;
pub const MAX_SOURCE_BYTES: usize = 1024 * 1024;
pub const MAX_PATH_DEPTH: usize = 4;
pub const SOURCE_EXTENSIONS: &[&str] = &[".json", ".ts", ".md"];
/// Base64 inflates 1 MiB of files to ~1.34 MiB; the rest is JSON framing.
pub const MAX_BUNDLE_BODY_BYTES: usize = 2 * 1024 * 1024;

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
struct SourceBundle {
    protocol: u32,
    feature: String,
    files: BTreeMap<String, String>,
}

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
        return Err(RegistryError::not_found());
    }

    let value = json::parse(bytes, MAX_BUNDLE_BODY_BYTES)?;
    let bundle: SourceBundle = json::from_value(value.clone())?;
    let total = validate(&bundle, feature_slug)?;

    let canonical = digest::canonical(&value)?;
    let source_digest = digest::of_bytes(&canonical);

    let feature = find_or_create_feature(&application, feature_slug).await?;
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
    blobs::get_json(&draft.source_digest).await
}

pub async fn find_feature(application: &HostApplication, slug: &str) -> laravel::Result<Option<Feature>> {
    Feature::query()
        .filter(Feature::application_id.eq(application.id) & Feature::slug.eq(slug))
        .first()
        .await
}

async fn find(feature: &Feature, source_digest: &str) -> laravel::Result<Option<FeatureDraft>> {
    FeatureDraft::query()
        .filter(FeatureDraft::feature_id.eq(feature.id) & FeatureDraft::source_digest.eq(source_digest))
        .first()
        .await
}

async fn find_or_create_feature(application: &HostApplication, slug: &str) -> laravel::Result<Feature> {
    if let Some(feature) = find_feature(application, slug).await? {
        return Ok(feature);
    }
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

/// Checks the bundle against contracts §2 and returns its decoded size.
fn validate(bundle: &SourceBundle, feature_slug: &str) -> laravel::Result<usize> {
    if bundle.protocol != 1 {
        return Err(RegistryError::invalid("Unsupported protocol version."));
    }
    if bundle.feature != feature_slug {
        return Err(RegistryError::invalid(
            "The bundle's feature must match the feature in the path.",
        ));
    }
    if bundle.files.is_empty() || bundle.files.len() > MAX_FILES {
        return Err(RegistryError::invalid(format!("A bundle has 1 to {MAX_FILES} files.")));
    }
    if !bundle.files.contains_key("feature.json") {
        return Err(RegistryError::invalid(
            "A bundle needs a feature.json manifest template.",
        ));
    }

    let mut total = 0;
    for (path, encoded) in &bundle.files {
        if !paths::is_bundle_path(path, MAX_PATH_DEPTH, SOURCE_EXTENSIONS) {
            return Err(RegistryError::invalid(format!("Invalid file path: {path:.80}")));
        }
        let decoded = STANDARD
            .decode(encoded)
            .map_err(|_| RegistryError::invalid(format!("{path:.80} is not valid base64.")))?;
        if decoded.len() > MAX_FILE_BYTES {
            return Err(RegistryError::TooLarge(format!("{path:.80} is over {MAX_FILE_BYTES} bytes.")).into());
        }
        if std::str::from_utf8(&decoded).is_err() {
            return Err(RegistryError::invalid(format!("{path:.80} is not UTF-8 text.")));
        }
        total += decoded.len();
    }
    if total > MAX_SOURCE_BYTES {
        return Err(
            RegistryError::TooLarge(format!("Bundles are limited to {MAX_SOURCE_BYTES} bytes of files.")).into(),
        );
    }
    Ok(total)
}

/// An application's features, by slug.
pub async fn features(application: &HostApplication) -> laravel::Result<Vec<Feature>> {
    Feature::query()
        .filter(Feature::application_id.eq(application.id))
        .order_by(Feature::slug.asc())
        .get()
        .await
}

/// A feature's draft revisions, newest first.
pub async fn list(feature: &Feature) -> laravel::Result<Vec<FeatureDraft>> {
    FeatureDraft::query()
        .filter(FeatureDraft::feature_id.eq(feature.id))
        .order_by(FeatureDraft::revision.desc())
        .get()
        .await
}

/// One revision of a feature.
pub async fn revision(feature: &Feature, revision: i64) -> laravel::Result<Option<FeatureDraft>> {
    FeatureDraft::query()
        .filter(FeatureDraft::feature_id.eq(feature.id) & FeatureDraft::revision.eq(revision))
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
            let bytes = STANDARD
                .decode(encoded)
                .map_err(|_| laravel::Error::msg(format!("draft {}: {path} is not base64", draft.id)))?;
            let text = String::from_utf8(bytes)
                .map_err(|_| laravel::Error::msg(format!("draft {}: {path} is not UTF-8", draft.id)))?;
            Ok((path, text))
        })
        .collect()
}
