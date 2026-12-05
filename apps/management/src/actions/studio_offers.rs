//! Trusted revisions offered to Studio (ADR-0020). A provider engineer offers a succeeded build of
//! a provider feature to the Studio tenants of its environment, with pinned synthetic preview data
//! checked against the active contract and the revision's own storage. An offer grants nothing:
//! a tenant can preview it and request it, and a provider approves each request.

use std::collections::BTreeMap;

use eachform_protocol::ContractBundle;
use laravel::db;
use laravel::model::create;
use laravel::str::Uuid;
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value, json};

use crate::actions::access::{Member, Trace};
use crate::actions::revision_contents::{self, RevisionContents};
use crate::actions::{audit, builds, contracts, previews};
use crate::models::{Ability, Artifact, BuildStatus, Feature, StudioOffer};
use crate::support::errors::{OrNotFound, RegistryError};
use crate::support::{blobs, digest, json};

/// The fixtures (as before) plus an optional feature plan (≤ 64 KiB).
pub const MAX_BODY_BYTES: usize = 192 * 1024;
const MAX_PLAN_BYTES: usize = 64 * 1024;
const MAX_SAMPLES: usize = 8;
const MAX_RECORDS: usize = 50;

/// `POST …/environments/{env}/studio-offers`.
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct OfferRequest {
    pub build_id: Uuid,
    pub artifact_digest: String,
    pub fixtures: Value,
    /// The capability catalog the plan was pinned to, as the provider states it (management
    /// cannot verify it: the catalog does not state its own digest yet).
    #[serde(default)]
    pub catalog_digest: Option<String>,
    /// The feature plan the revision was built from (ADR-0033), so Studio's engine can refine it
    /// without the host listing plans. Needs `catalogDigest`; the engine re-lowers it before use.
    #[serde(default)]
    pub plan: Option<Value>,
}

/// Pinned synthetic preview data: page context, resource outputs, records and sample people.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PreviewFixtures {
    pub fixtures: u32,
    pub feature: String,
    #[serde(default)]
    pub description: Option<String>,
    #[serde(default)]
    pub page_context: BTreeMap<String, String>,
    #[serde(default)]
    pub resources: Map<String, Value>,
    #[serde(default)]
    pub records: BTreeMap<String, Vec<FixtureRecord>>,
    pub samples: Vec<Sample>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct FixtureRecord {
    pub id: String,
    pub version: u64,
    pub created_at: String,
    pub updated_at: String,
    pub updated_by: String,
    pub body: Map<String, Value>,
}

/// A person the preview shows the revision to: an allowed or a blocked example.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Sample {
    pub id: String,
    pub label: String,
    pub roles: Vec<String>,
    #[serde(default)]
    pub other_organization: bool,
}

/// What `offer` answers.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OfferView {
    pub id: Uuid,
    pub feature: String,
    pub version: String,
    pub artifact_digest: String,
    pub fixtures_digest: String,
    pub catalog_digest: Option<String>,
}

/// Offers a succeeded build of a provider feature to the environment's Studio tenants. Offering
/// the same artifact again returns the existing offer; a newer build of the same version
/// supersedes the older offer (its open requests can no longer be approved).
pub async fn offer(
    member: &Member,
    trace: &Trace,
    app: &str,
    environment: &str,
    request: OfferRequest,
) -> laravel::Result<(OfferView, bool)> {
    member.authorize(Ability::StartBuilds)?;
    let (application, environment) = member.environment(app, environment).await?;
    digest::require_digest(&request.artifact_digest)?;
    if let Some(catalog) = &request.catalog_digest {
        digest::require_digest(catalog)?;
    }
    let run = builds::find(member, request.build_id).await?;
    if run.application_id != application.id
        || run.environment_id != Some(environment.id)
        || run.scope_tenant_id.is_some()
    {
        return Err(RegistryError::Missing("build").into());
    }
    if run.status != BuildStatus::Succeeded || run.artifact_digest.as_deref() != Some(request.artifact_digest.as_str())
    {
        return Err(RegistryError::conflict(
            "Only the artifact of a succeeded build of this environment can be offered.",
        ));
    }
    let artifact = Artifact::first_where(Artifact::digest.eq(request.artifact_digest.as_str()))
        .await?
        .or_not_found()?;
    let feature = Feature::find(artifact.feature_id).await?.or_not_found()?;
    if feature.owner_tenant_id.is_some() {
        return Err(RegistryError::Missing("build").into());
    }
    let contents = revision_contents::load(&artifact).await?;
    let contract = contracts::active(&environment)
        .await?
        .ok_or_else(|| RegistryError::conflict("The environment has no active contract."))?;
    let fixtures = check_fixtures(&request.fixtures, &feature.slug, &contents, &contract.bundle)?;
    let fixtures_digest = blobs::put(&digest::canonical(&fixtures)?).await?;
    let plan_digest = match &request.plan {
        Some(plan) => {
            check_plan(
                plan,
                &feature,
                &artifact,
                request.catalog_digest.as_deref(),
                &contract.digest,
            )?;
            Some(blobs::put(&digest::canonical(plan)?).await?)
        }
        None => None,
    };

    db::transaction(async |_| {
        contracts::lock_environment(&environment).await?;
        let existing = StudioOffer::query()
            .filter(StudioOffer::environment_id.eq(environment.id) & StudioOffer::artifact_id.eq(artifact.id))
            .first()
            .await?;
        if let Some(existing) = existing {
            return Ok((view(&existing, &feature.slug, &artifact.digest), false));
        }
        let now = laravel::now().timestamp();
        db::query!(
            "UPDATE studio_offers SET superseded_at = {now}, updated_at = {now}
              WHERE environment_id = {environment.id} AND feature_id = {feature.id}
                AND version = {artifact.version} AND superseded_at IS NULL AND tenant_id IS NULL"
        )
        .update()
        .await?;
        let offer = create!(StudioOffer {
            id: laravel::str::uuid7(),
            environment_id: environment.id,
            feature_id: feature.id,
            build_run_id: run.id,
            artifact_id: artifact.id,
            version: artifact.version.as_str(),
            fixtures_digest: fixtures_digest.as_str(),
            catalog_digest: request.catalog_digest.clone(),
            offered_by: Some(member.user_id),
            plan_digest: plan_digest.clone(),
        })
        .await?;
        audit::record(
            &member.actor(),
            trace,
            audit::Change {
                action: "studio.offer.created",
                subject_type: "studio_offer",
                subject_id: offer.id.to_string(),
                organization_id: Some(member.organization_id),
                application_id: Some(application.id),
                environment_id: Some(environment.id),
                current: Some(json!({
                    "feature": feature.slug,
                    "version": artifact.version,
                    "artifact": artifact.digest,
                    "fixtures": fixtures_digest,
                    "catalog": request.catalog_digest,
                    "plan": plan_digest,
                })),
                ..Default::default()
            },
        )
        .await?;
        Ok((view(&offer, &feature.slug, &artifact.digest), true))
    })
    .await
}

fn view(offer: &StudioOffer, feature: &str, artifact: &str) -> OfferView {
    OfferView {
        id: offer.id,
        feature: feature.to_owned(),
        version: offer.version.clone(),
        artifact_digest: artifact.to_owned(),
        fixtures_digest: offer.fixtures_digest.clone(),
        catalog_digest: offer.catalog_digest.clone(),
    }
}

/// Checks an offered plan as far as the control plane can without lowering it: a schema-valid
/// feature plan of this feature at the revision's version, pinned to the stated catalog and the
/// active contract. Whether it lowers to the revision's manifest is the engine's check.
fn check_plan(
    plan: &Value,
    feature: &Feature,
    artifact: &Artifact,
    catalog: Option<&str>,
    contract: &str,
) -> laravel::Result<()> {
    let invalid = |message: &str| Err(RegistryError::invalid(format!("Plan: {message}")));
    let Some(catalog) = catalog else {
        return invalid("an offered plan needs `catalogDigest`, the catalog it is pinned to.");
    };
    if digest::canonical(plan)?.len() > MAX_PLAN_BYTES {
        return invalid("a plan is at most 64 KiB.");
    }
    if let Err(error) = eachform_protocol::validate_value(eachform_protocol::Document::FeaturePlan, plan) {
        return Err(RegistryError::invalid(format!(
            "Plan: not a valid feature plan: {error}"
        )));
    }
    if plan["feature"]["id"] != feature.slug.as_str() || plan["feature"]["version"] != artifact.version.as_str() {
        return invalid("it is not a plan of this feature and version.");
    }
    if plan["pins"]["catalog"] != catalog || plan["pins"]["contract"] != contract {
        return invalid("it is not pinned to the stated catalog and the active contract.");
    }
    Ok(())
}

/// Checks preview fixtures: resource outputs against the contract's output schemas, records
/// against the revision's record schemas (and the record envelope), and the samples.
pub fn check_fixtures(
    value: &Value,
    feature: &str,
    contents: &RevisionContents,
    contract: &Value,
) -> laravel::Result<PreviewFixtures> {
    let fixtures: PreviewFixtures = json::from_value(value.clone())?;
    let invalid = |message: String| Err(RegistryError::invalid(format!("Preview fixtures: {message}")));
    if fixtures.fixtures != 1 || fixtures.feature != feature {
        return invalid(format!("`fixtures` must be 1 and `feature` must be `{feature}`."));
    }
    if fixtures.page_context.len() > 8 || fixtures.page_context.values().any(|v| v.is_empty() || v.len() > 128) {
        return invalid("at most 8 page context values of 1 to 128 characters.".to_owned());
    }
    if fixtures.samples.is_empty() || fixtures.samples.len() > MAX_SAMPLES {
        return invalid(format!("1 to {MAX_SAMPLES} samples."));
    }
    for sample in &fixtures.samples {
        let name_ok = |name: &str| {
            !name.is_empty()
                && name.len() <= 64
                && name
                    .bytes()
                    .all(|b| b.is_ascii_lowercase() || b == b'-' || b.is_ascii_digit())
        };
        if !name_ok(&sample.id)
            || sample.label.is_empty()
            || sample.label.len() > 120
            || sample.roles.len() > 8
            || !sample.roles.iter().all(|r| name_ok(r))
        {
            return invalid(format!(
                "sample `{:.64}` needs a kebab-case id, a label and role names.",
                sample.id
            ));
        }
    }

    let bundle: ContractBundle = json::from_value(contract.clone())?;
    let mut issues = Vec::new();
    for (name, output) in &fixtures.resources {
        let schema = bundle.resources.get(name).map(|resource| resource.output.as_str());
        previews::check(
            &bundle.schemas,
            previews::Target::Resource,
            name,
            schema,
            output,
            &mut issues,
        );
    }
    if let Some(issue) = issues.first() {
        return invalid(format!("resource `{}` {}: {}", issue.name, issue.path, issue.message));
    }
    for (collection, records) in &fixtures.records {
        let Some(definition) = contents.storage.as_ref().and_then(|s| s.collections.get(collection)) else {
            return invalid(format!("the revision declares no collection `{collection:.64}`."));
        };
        if records.len() > MAX_RECORDS {
            return invalid(format!("at most {MAX_RECORDS} records per collection."));
        }
        let schema = serde_json::to_value(&definition.record)?;
        for record in records {
            let envelope_ok = !record.id.is_empty()
                && record.id.len() <= 64
                && record
                    .id
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
                && record.version >= 1
                && is_timestamp(&record.created_at)
                && is_timestamp(&record.updated_at)
                && record.updated_at >= record.created_at
                && !record.updated_by.is_empty()
                && record.updated_by.len() <= 128;
            if !envelope_ok {
                return invalid(format!(
                    "record `{:.64}` of `{collection}` has an invalid envelope.",
                    record.id
                ));
            }
            let errors = previews::schema_errors(&schema, &Value::Object(record.body.clone()))
                .ok_or_else(|| RegistryError::invalid("The record schema does not compile."))?;
            if let Some((path, message)) = errors.first() {
                return invalid(format!("record `{}` of `{collection}` {path}: {message}", record.id));
            }
        }
    }
    Ok(fixtures)
}

/// `YYYY-MM-DDTHH:MM:SS.mmmZ`, as `toISOString` writes it.
fn is_timestamp(text: &str) -> bool {
    let bytes = text.as_bytes();
    bytes.len() == 24
        && bytes.iter().enumerate().all(|(i, b)| match i {
            4 | 7 => *b == b'-',
            10 => *b == b'T',
            13 | 16 => *b == b':',
            19 => *b == b'.',
            23 => *b == b'Z',
            _ => b.is_ascii_digit(),
        })
}
