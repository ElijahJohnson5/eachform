use laravel::auth::Authenticated;
use laravel::inertia::Page;
use laravel::prelude::*;

use crate::actions::releases;
use crate::http::handlers::draft_previews::{self, Preview, PreviewPanel, PreviewQuery, PreviewSource, ui_paths};
use crate::http::web;
use crate::models::{Feature, User};
use crate::support::errors::OrNotFound;

/// `GET /orgs/{org}/apps/{app}/artifacts/{digest}/preview?environment=`: a built artifact's UI
/// trees (the files a runtime would serve), rendered like a draft preview.
pub async fn show(
    user: Authenticated<User>,
    Params((org, app, digest)): Params<(String, String, String)>,
    Query(query): Query<PreviewQuery>,
) -> laravel::Result<Page> {
    let (member, organization) = web::member(&user, &org).await?;
    let application = member.application(&app).await?;
    let artifact = releases::artifact(&member, application.id, &digest)
        .await?
        .or_not_found()?;
    let feature = Feature::find(artifact.feature_id).await?.or_not_found()?;

    let mut panels = Vec::new();
    for (slot, path) in ui_paths(&artifact.manifest) {
        panels.push(PreviewPanel {
            tree: releases::json_file(&artifact, &path).await?,
            slot,
            path,
        });
    }
    let storage = match artifact.manifest["storage"]["path"].as_str() {
        Some(path) => releases::json_file(&artifact, path).await?,
        None => None,
    };

    draft_previews::page(
        &member,
        &organization,
        &application,
        query.environment.as_deref(),
        Preview {
            feature: feature.slug,
            source: PreviewSource {
                kind: "artifact",
                revision: None,
                version: Some(artifact.version.clone()),
                digest: artifact.digest.clone(),
            },
            panels,
            storage,
            acceptance: None,
        },
    )
    .await
}
