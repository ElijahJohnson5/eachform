//! An environment's provider builds, newest first, for `eachform status`, `templates offer` and
//! `ship` (E7-d): the CLI finds "the latest succeeded build of a feature" here instead of in a
//! local file. Studio draft builds (one tenant's, ADR-0024) are not listed.

use std::collections::HashMap;

use laravel::pagination::CursorPaginator;
use laravel::str::Uuid;
use laravel::time::Timestamp;
use serde::Serialize;

use crate::actions::access::Member;
use crate::actions::drafts;
use crate::models::{Ability, Artifact, BuildRun, BuildStatus, Feature, FeatureDraft};
use crate::support::errors::RegistryError;

pub const DEFAULT_LIMIT: u32 = 20;
pub const MAX_LIMIT: u32 = 100;

/// One build as the list shows it.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BuildSummary {
    pub id: Uuid,
    pub feature: Option<String>,
    pub revision: Option<i64>,
    pub state: BuildStatus,
    pub attempts: i64,
    pub artifact_digest: Option<String>,
    /// The artifact's version, once the build produced one.
    pub version: Option<String>,
    pub created_at: Timestamp,
    pub finished_at: Option<Timestamp>,
}

/// What to list: one feature's builds, builds in one state, and the page size.
#[derive(Debug, Default)]
pub struct BuildFilter {
    pub feature: Option<String>,
    pub status: Option<String>,
    pub limit: Option<u32>,
}

/// The builds of `app`/`environment`, newest first, one cursor page (`?cursor=`) at a time.
pub async fn list(
    member: &Member,
    app: &str,
    environment: &str,
    filter: BuildFilter,
) -> laravel::Result<CursorPaginator<BuildSummary>> {
    member.authorize(Ability::View)?;
    let (application, environment) = member.environment(app, environment).await?;
    let status = filter.status.as_deref().map(status_of).transpose()?;
    let feature = match filter.feature.as_deref() {
        Some(slug) => match drafts::find_feature(&application, slug).await? {
            Some(feature) => Some(feature.id),
            // An unknown feature has no builds; an id that matches nothing says so.
            None => Some(Uuid::nil()),
        },
        None => None,
    };
    let limit = filter.limit.unwrap_or(DEFAULT_LIMIT).clamp(1, MAX_LIMIT);

    let page = BuildRun::query()
        .filter(
            BuildRun::application_id.eq(application.id)
                & BuildRun::environment_id.eq(environment.id)
                & BuildRun::scope_tenant_id.is_null(),
        )
        .when_some(feature, |query, feature| query.filter(BuildRun::feature_id.eq(feature)))
        .when_some(status, |query, status| query.filter(BuildRun::status.eq(status)))
        .order_by(BuildRun::created_at.desc())
        .order_by(BuildRun::id.desc())
        .cursor_paginate(u64::from(limit))
        .await?
        .with_query_string();

    let runs = page.items();
    let features = slugs(runs).await?;
    let revisions = revisions(runs).await?;
    let versions = versions(runs).await?;
    Ok(page.map(|run| BuildSummary {
        feature: run.feature_id.and_then(|id| features.get(&id).cloned()),
        revision: run.draft_id.and_then(|id| revisions.get(&id).copied()),
        version: versions.get(&run.id).cloned(),
        id: run.id,
        state: run.status,
        attempts: run.attempts,
        artifact_digest: run.artifact_digest,
        created_at: run.created_at,
        finished_at: run.finished_at,
    }))
}

fn status_of(status: &str) -> laravel::Result<BuildStatus> {
    serde_json::from_value(serde_json::Value::String(status.to_owned())).map_err(|_| {
        RegistryError::invalid("status is one of queued, leased, running, succeeded, failed, cancelled, expired.")
    })
}

async fn slugs(runs: &[BuildRun]) -> laravel::Result<HashMap<Uuid, String>> {
    let ids: Vec<Uuid> = runs.iter().filter_map(|run| run.feature_id).collect();
    Ok(Feature::query()
        .filter(Feature::id.is_in(ids))
        .get()
        .await?
        .into_iter()
        .map(|feature| (feature.id, feature.slug))
        .collect())
}

async fn revisions(runs: &[BuildRun]) -> laravel::Result<HashMap<Uuid, i64>> {
    let ids: Vec<Uuid> = runs.iter().filter_map(|run| run.draft_id).collect();
    Ok(FeatureDraft::query()
        .filter(FeatureDraft::id.is_in(ids))
        .get()
        .await?
        .into_iter()
        .map(|draft| (draft.id, draft.revision))
        .collect())
}

async fn versions(runs: &[BuildRun]) -> laravel::Result<HashMap<Uuid, String>> {
    let ids: Vec<Uuid> = runs.iter().map(|run| run.id).collect();
    Ok(Artifact::query()
        .filter(Artifact::build_run_id.is_in(ids))
        .get()
        .await?
        .into_iter()
        .map(|artifact| (artifact.build_run_id, artifact.version))
        .collect())
}
