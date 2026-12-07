//! `GET /orgs/{org}/custom/{*path}`: the organization's feature pages (`custom.page`), one route
//! for all of them, with no Console code per feature. The SDK asks the runtime which page this
//! organization has at the path, checks the page's audience and the Console's page rule
//! (`eachform/access.rs`), and serves its data through the Console's resources and feature
//! storage; the page renders through `@eachform/react` with the Console's components, and its
//! forms submit to `/api/eachform/orgs/{org}/page-submit`, which resolves the page again.
//!
//! - **One 404 for everything not there**: no such page, a page this member may not open, a
//!   path that is not the page's own, another organization's page and an organization the user
//!   does not belong to all get the Console's ordinary 404.
//! - **Canonical paths**: a child page asked for by its slug alone redirects to its path.
//! - **Off** (D7): with Console features not on, the route is a plain 404 and nothing runs.

use eachform_server::{PageLookup, PageResult};
use laravel::auth::Authenticated;
use laravel::config::Section;
use laravel::inertia;
use laravel::prelude::*;
use serde::Serialize;
use serde_json::{Map, Value};

use crate::config::console_features::ConsoleFeatures;
use crate::eachform::context::resolved;
use crate::eachform::host;
use crate::http::handlers::{console_nav, draft_pages};
use crate::http::web::{self, OrgContext};
use crate::models::User;

/// The page surface this route serves.
pub const SURFACE: &str = "custom.page";

/// The route context a URL may give a page (the surface's context schema checks it again).
#[laravel::query]
#[derive(Debug, Serialize)]
pub struct PageQuery {
    #[validate(max_length(128))]
    app: Option<String>,
    /// A Studio draft of the page (`?eachform-preview=<conversation>`): `draft_pages.rs`.
    #[serde(rename = "eachform-preview")]
    #[validate(max_length(64))]
    preview: Option<String>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ShowProps {
    pub org: OrgContext,
    pub surface: &'static str,
    /// The resolved page (`slug`, `title`, `trail`, `parents`, `panel`); `None` when the
    /// runtime could not answer.
    pub page: Option<Value>,
    /// The page's own path, top page first.
    pub path: Vec<String>,
    pub page_context: Map<String, Value>,
    /// Quote it to support when the page is unavailable.
    pub diagnostic_id: Option<String>,
}

pub async fn show(
    config: Section<ConsoleFeatures>,
    user: Authenticated<User>,
    Params((org, path)): Params<(String, String)>,
    Query(query): Query<PageQuery>,
) -> laravel::Result<Response> {
    if !config.is_on() {
        return Err(laravel::abort(404));
    }
    let (member, organization) = web::member(&user, &org).await?;
    let console = host::resolve().await?;
    let mut page_context = Map::new();
    if let Some(app) = query.app.filter(|app| !app.is_empty()) {
        page_context.insert("app".to_owned(), Value::String(app));
    }
    if let Some(conversation) = query.preview {
        return draft_pages::show(&member, &organization, &path, page_context, &conversation).await;
    }
    let lookup = PageLookup {
        surface: SURFACE.to_owned(),
        path: Some(path.split('/').map(str::to_owned).collect()),
        slug: None,
        page_context: page_context.clone(),
    };
    let session = resolved(member.clone(), organization.clone());
    let result = console
        .server
        .resolve_page(Some(&session), &lookup)
        .await
        .map_err(|error| laravel::Error::msg(error.to_string()))?;
    let (page, path, diagnostic_id) = match result {
        PageResult::NotFound => return Err(laravel::abort(404)),
        PageResult::Ok {
            path: canonical,
            canonical: false,
            ..
        } => return Ok(Redirect::to(href(&org, &canonical, &page_context)).into_response()),
        PageResult::Ok { page, path, .. } => (Some(page), path, None),
        PageResult::Unavailable { diagnostic_id } => (None, Vec::new(), Some(diagnostic_id)),
    };
    console_nav::share(&member).await?;
    Ok(inertia::render(
        "custom/Show",
        ShowProps {
            org: web::context(&member, &organization),
            surface: SURFACE,
            page,
            path,
            page_context,
            diagnostic_id,
        },
    )
    .into_response())
}

/// `/orgs/{org}/custom/{path}` with the route context as its query.
fn href(org: &str, path: &[String], context: &Map<String, Value>) -> String {
    let query: Vec<String> = context
        .iter()
        .filter_map(|(key, value)| value.as_str().map(|value| format!("{key}={}", encode(value))))
        .collect();
    let base = format!("/orgs/{org}/custom/{}", path.join("/"));
    if query.is_empty() {
        base
    } else {
        format!("{base}?{}", query.join("&"))
    }
}

fn encode(value: &str) -> String {
    value
        .bytes()
        .map(|byte| match byte {
            b'a'..=b'z' | b'A'..=b'Z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => char::from(byte).to_string(),
            _ => format!("%{byte:02X}"),
        })
        .collect()
}
