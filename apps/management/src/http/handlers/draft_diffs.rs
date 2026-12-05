use std::collections::BTreeMap;

use laravel::auth::Authenticated;
use laravel::inertia::{self, Page};
use laravel::prelude::*;
use serde::Serialize;

use crate::actions::drafts;
use crate::http::handlers::console_nav;
use crate::http::web::{self, AppRef, OrgContext};
use crate::models::{Feature, User};
use crate::support::errors::OrNotFound;

#[laravel::query]
#[derive(Debug)]
pub struct DiffQuery {
    #[validate(min_value(1))]
    against: Option<i64>,
}

/// One side of the comparison.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Side {
    pub revision: i64,
    pub source_digest: String,
    pub files: BTreeMap<String, String>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ShowProps {
    pub org: OrgContext,
    pub app: AppRef,
    pub feature: Feature,
    pub base: Side,
    pub compared: Side,
    pub revisions: Vec<i64>,
}

/// `GET …/features/{feature}/drafts/{revision}/diff?against={base}`: both revisions' files
/// (each bundle is at most 1 MiB of text); the page computes a bounded line diff. Without
/// `against`, the previous revision is the base.
pub async fn show(
    user: Authenticated<User>,
    Params((org, app, slug, revision)): Params<(String, String, String, i64)>,
    Query(query): Query<DiffQuery>,
) -> laravel::Result<Page> {
    let (member, organization) = web::member(&user, &org).await?;
    let application = member.application(&app).await?;
    let feature = drafts::find_feature(&application, &slug).await?.or_not_found()?;
    let head = drafts::revision(&feature, revision).await?.or_not_found()?;
    let base_revision = query.against.unwrap_or(revision - 1);
    let base = drafts::revision(&feature, base_revision).await?.or_not_found()?;
    let revisions = drafts::list(&feature)
        .await?
        .iter()
        .map(|draft| draft.revision)
        .collect();

    console_nav::share(&member).await?;
    Ok(inertia::render(
        "drafts/Diff",
        ShowProps {
            org: web::context(&member, &organization),
            app: AppRef::from(&application),
            base: Side {
                revision: base.revision,
                files: drafts::files(&base).await?,
                source_digest: base.source_digest,
            },
            compared: Side {
                revision: head.revision,
                files: drafts::files(&head).await?,
                source_digest: head.source_digest,
            },
            revisions,
            feature,
        },
    ))
}
