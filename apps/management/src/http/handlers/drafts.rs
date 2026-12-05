use std::collections::BTreeMap;

use laravel::auth::Authenticated;
use laravel::inertia::{self, Page};
use laravel::prelude::*;
use laravel::time::Timestamp;
use serde::Serialize;
use serde_json::Value;

use crate::actions::access::Trace;
use crate::actions::{drafts, environments};
use crate::http::handlers::console_nav;
use crate::http::handlers::features::{BuildTarget, build_target};
use crate::http::web::{self, AppRef, OrgContext};
use crate::models::{Feature, User};
use crate::support::errors::OrNotFound;

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DraftView {
    pub revision: i64,
    pub source_digest: String,
    pub file_count: i32,
    pub source_size: i64,
    pub author: Option<String>,
    pub created_at: Timestamp,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ShowProps {
    pub org: OrgContext,
    pub app: AppRef,
    pub feature: Feature,
    pub draft: DraftView,
    /// The draft's files as text, by path.
    pub files: BTreeMap<String, String>,
    /// `feature.json`, the manifest template, when it parses.
    pub manifest: Option<Value>,
    pub revisions: Vec<i64>,
    pub environments: Vec<BuildTarget>,
}

/// `POST /orgs/{org}/apps/{app}/features/{feature}/drafts` (engineers and owners). The body is
/// the same JSON source bundle the CLI pushes (contracts §2), read raw so its digest is computed
/// over exactly what the browser sent; `drafts::push` validates it authoritatively.
pub async fn store(
    user: Authenticated<User>,
    Params((org, app, feature)): Params<(String, String, String)>,
    request: Request,
) -> laravel::Result<Redirect> {
    let (member, _) = web::member(&user, &org).await?;
    let body = request.content().map_or(&[][..], |bytes| bytes.as_ref());
    let (draft, created) = web::on_field(
        drafts::push(&member, &Trace::new(), &app, &feature, body).await,
        "bundle",
    )?;
    let message = if created {
        format!("Pushed revision {}.", draft.revision)
    } else {
        format!("Identical to revision {}; nothing new was pushed.", draft.revision)
    };
    inertia::flash("toast", message)?;
    Ok(Redirect::to(format!(
        "/orgs/{org}/apps/{app}/features/{feature}/drafts/{}",
        draft.revision
    )))
}

/// `GET /orgs/{org}/apps/{app}/features/{feature}/drafts/{revision}`: files and manifest.
pub async fn show(
    user: Authenticated<User>,
    Params((org, app, slug, revision)): Params<(String, String, String, i64)>,
) -> laravel::Result<Page> {
    let (member, organization) = web::member(&user, &org).await?;
    let application = member.application(&app).await?;
    let feature = drafts::find_feature(&application, &slug).await?.or_not_found()?;
    let draft = drafts::revision(&feature, revision).await?.or_not_found()?;
    let files = drafts::files(&draft).await?;
    // A declarative bundle (ADR-0017) carries its built manifest instead of a template.
    let manifest = files
        .get("feature.json")
        .or_else(|| files.get("manifest.json"))
        .and_then(|text| serde_json::from_str(text).ok());
    let author = match draft.author_id {
        Some(id) => User::find(id).await?.map(|user| user.name),
        None => None,
    };
    let revisions = drafts::list(&feature)
        .await?
        .iter()
        .map(|draft| draft.revision)
        .collect();

    console_nav::share(&member).await?;
    Ok(inertia::render(
        "drafts/Show",
        ShowProps {
            org: web::context(&member, &organization),
            app: AppRef::from(&application),
            draft: DraftView {
                revision: draft.revision,
                source_digest: draft.source_digest,
                file_count: draft.file_count,
                source_size: draft.source_size,
                author,
                created_at: draft.created_at,
            },
            files,
            manifest,
            revisions,
            environments: environments::list(&application)
                .await?
                .iter()
                .map(build_target)
                .collect(),
            feature,
        },
    ))
}
