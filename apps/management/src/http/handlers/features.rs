use std::collections::BTreeMap;

use laravel::auth::Authenticated;
use laravel::config::Section;
use laravel::inertia::{self, Page};
use laravel::prelude::*;
use laravel::str::Uuid;
use laravel::time::Timestamp;
use serde::Serialize;
use serde_json::Value;

use crate::actions::console_reviews::TenantRef;
use crate::actions::feature_status::{self, FeatureSummary, TenantStatus};
use crate::actions::{builds, drafts, environments, releases};
use crate::config::console_features::ConsoleFeatures;
use crate::http::handlers::console_nav;
use crate::http::web::{self, AppRef, OrgContext};
use crate::models::{BuildRun, BuildStatus, Environment, Feature, FeatureDraft, User};
use crate::support::errors::OrNotFound;
use crate::support::names::Names;

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DraftRow {
    pub revision: i64,
    pub source_digest: String,
    pub file_count: i32,
    pub source_size: i64,
    pub author: Option<String>,
    pub created_at: Timestamp,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BuildRow {
    pub id: Uuid,
    pub state: BuildStatus,
    pub revision: Option<i64>,
    pub environment: Option<String>,
    pub attempts: i64,
    pub artifact_digest: Option<String>,
    pub error: Option<String>,
    pub created_at: Timestamp,
    pub finished_at: Option<Timestamp>,
}

/// What the build report says about an artifact's tests.
#[derive(Debug, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Evidence {
    pub outcome: Option<String>,
    pub tests_passed: usize,
    pub tests_failed: usize,
    pub reproducible: Option<bool>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ReleaseRow {
    pub digest: String,
    pub version: String,
    pub build_run_id: Uuid,
    pub revision: Option<i64>,
    pub source_digest: String,
    pub contract_digest: String,
    pub permissions: Names,
    pub collections: Names,
    pub hooks: Names,
    pub approved: bool,
    pub approved_by: Option<String>,
    pub approved_at: Option<Timestamp>,
    pub created_at: Timestamp,
    pub evidence: Evidence,
}

/// An environment builds can run against: only those with an active contract.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BuildTarget {
    pub name: String,
    pub has_active_contract: bool,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ShowProps {
    pub org: OrgContext,
    pub app: AppRef,
    pub feature: Feature,
    pub drafts: Vec<DraftRow>,
    pub builds: Vec<BuildRow>,
    pub releases: Vec<ReleaseRow>,
    pub environments: Vec<BuildTarget>,
    /// Each tenant's state of the feature per environment (live, deploying, waiting for review…).
    pub tenants: Vec<TenantStatus>,
    /// The tenant that made the feature in Studio (ADR-0033); `None` for the provider's.
    pub made_by: Option<TenantRef>,
    /// The Console's own Eachform slot route (DF-1 spike); `None` while features are off.
    pub eachform: Option<EachformHost>,
}

/// Where the page's `EachformProvider` posts (`handlers/eachform_host.rs`).
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct EachformHost {
    pub slot_endpoint: String,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct IndexProps {
    pub org: OrgContext,
    pub app: AppRef,
    pub features: Vec<FeatureSummary>,
}

/// `GET /orgs/{org}/apps/{app}/features`: the provider's features, each with its newest version
/// and how many tenants have it live, deploying, blocked or waiting for review.
pub async fn index(user: Authenticated<User>, Params((org, app)): Params<(String, String)>) -> laravel::Result<Page> {
    let (member, organization) = web::member(&user, &org).await?;
    let application = member.application(&app).await?;
    let mut features = Vec::new();
    for feature in drafts::console_features(&application).await? {
        features.push(feature_status::summary(&application, &feature).await?);
    }
    console_nav::share(&member).await?;
    Ok(inertia::render(
        "features/Index",
        IndexProps {
            org: web::context(&member, &organization),
            app: AppRef::from(&application),
            features,
        },
    ))
}

/// Releases with test evidence shown on the feature page; each reads its build report.
const RELEASES_SHOWN: usize = 20;

/// `GET /orgs/{org}/apps/{app}/features/{feature}`: where the feature stands for each tenant, then
/// its releases, builds and drafts.
pub async fn show(
    user: Authenticated<User>,
    console_features: Section<ConsoleFeatures>,
    Params((org, app, slug)): Params<(String, String, String)>,
) -> laravel::Result<Page> {
    let (member, organization) = web::member(&user, &org).await?;
    let application = member.application(&app).await?;
    let feature = drafts::find_console_feature(&application, &slug)
        .await?
        .or_not_found()?;
    let environments = environments::list(&application).await?;

    let draft_list = drafts::list(&feature).await?;
    let runs = builds::for_feature(feature.id).await?;
    let artifacts = releases::artifacts(feature.id).await?;
    let tenants = feature_status::of_feature(&application, &feature).await?;
    console_nav::share(&member).await?;

    let mut user_ids: Vec<i64> = draft_list.iter().filter_map(|draft| draft.author_id).collect();
    user_ids.extend(artifacts.iter().filter_map(|artifact| artifact.approved_by));
    let names: BTreeMap<i64, String> = User::query()
        .filter(User::id.is_in(user_ids))
        .get()
        .await?
        .into_iter()
        .map(|user| (user.id, user.name))
        .collect();
    let revision_of = |draft_id: Option<Uuid>| {
        draft_list
            .iter()
            .find(|draft| Some(draft.id) == draft_id)
            .map(|draft| draft.revision)
    };
    let environment_of = |id: Option<Uuid>| {
        environments
            .iter()
            .find(|environment| Some(environment.id) == id)
            .map(|environment| environment.name.clone())
    };

    let mut release_rows = Vec::new();
    for artifact in artifacts.iter().take(RELEASES_SHOWN) {
        let run = runs.iter().find(|run| run.id == artifact.build_run_id);
        release_rows.push(ReleaseRow {
            digest: artifact.digest.clone(),
            version: artifact.version.clone(),
            build_run_id: artifact.build_run_id,
            revision: run.and_then(|run| revision_of(run.draft_id)),
            source_digest: artifact.source_digest.clone(),
            contract_digest: artifact.contract_digest.clone(),
            permissions: artifact.requested_permissions(),
            collections: artifact.collections.clone(),
            hooks: artifact.hooks(),
            approved: artifact.is_approved(),
            approved_by: artifact.approved_by.and_then(|id| names.get(&id).cloned()),
            approved_at: artifact.approved_at,
            created_at: artifact.created_at,
            evidence: match run {
                Some(run) => evidence(builds::report(run).await?.as_ref()),
                None => Evidence::default(),
            },
        });
    }

    Ok(inertia::render(
        "features/Show",
        ShowProps {
            org: web::context(&member, &organization),
            app: AppRef::from(&application),
            drafts: draft_list.iter().map(|draft| draft_row(draft, &names)).collect(),
            builds: runs
                .iter()
                .map(|run| build_row(run, revision_of(run.draft_id), environment_of(run.environment_id)))
                .collect(),
            releases: release_rows,
            environments: environments.iter().map(build_target).collect(),
            tenants,
            made_by: feature_status::made_by(&feature).await?,
            eachform: console_features.enabled.then(|| EachformHost {
                slot_endpoint: format!("/api/eachform/orgs/{}/slots", organization.slug),
            }),
            feature,
        },
    ))
}

pub fn build_target(environment: &Environment) -> BuildTarget {
    BuildTarget {
        name: environment.name.clone(),
        has_active_contract: environment.active_contract_id.is_some(),
    }
}

fn draft_row(draft: &FeatureDraft, names: &BTreeMap<i64, String>) -> DraftRow {
    DraftRow {
        revision: draft.revision,
        source_digest: draft.source_digest.clone(),
        file_count: draft.file_count,
        source_size: draft.source_size,
        author: draft.author_id.and_then(|id| names.get(&id).cloned()),
        created_at: draft.created_at,
    }
}

fn build_row(run: &BuildRun, revision: Option<i64>, environment: Option<String>) -> BuildRow {
    BuildRow {
        id: run.id,
        state: run.status,
        revision,
        environment,
        attempts: run.attempts,
        artifact_digest: run.artifact_digest.clone(),
        error: run.error.clone(),
        created_at: run.created_at,
        finished_at: run.finished_at,
    }
}

/// Test counts and reproducibility from a build report (contracts §3).
pub fn evidence(report: Option<&Value>) -> Evidence {
    let Some(report) = report else {
        return Evidence::default();
    };
    let tests = report["tests"].as_array().map(Vec::as_slice).unwrap_or_default();
    let count = |outcome: &str| tests.iter().filter(|test| test["outcome"] == outcome).count();
    Evidence {
        outcome: report["outcome"].as_str().map(str::to_owned),
        tests_passed: count("passed"),
        tests_failed: count("failed"),
        reproducible: report["reproducible"].as_bool(),
    }
}
