use std::collections::BTreeMap;

use laravel::auth::Authenticated;
use laravel::inertia::{self, Page};
use laravel::prelude::*;
use serde::Serialize;
use serde_json::Value;

use crate::actions::access::Member;
use crate::actions::{contracts, drafts, environments};
use crate::http::handlers::console_nav;
use crate::http::web::{self, AppRef, OrgContext};
use crate::models::{Environment, HostApplication, Organization, User};
use crate::support::errors::OrNotFound;

#[laravel::query]
#[derive(Debug)]
pub struct PreviewQuery {
    #[validate(max_length(32))]
    pub environment: Option<String>,
}

/// Which immutable source the preview renders.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PreviewSource {
    pub kind: &'static str,
    pub revision: Option<i64>,
    pub digest: String,
    pub version: Option<String>,
}

/// One UI tree of the feature, for the slot it renders into.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PreviewPanel {
    pub slot: String,
    pub path: String,
    pub tree: Option<Value>,
}

/// The parts of the active contract the preview needs: slot context and resource output
/// schemas for fixtures, and actions to describe simulated calls.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PreviewContract {
    pub digest: String,
    pub slots: Value,
    pub resources: Value,
    pub actions: Value,
    pub schemas: Value,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ShowProps {
    pub org: OrgContext,
    pub app: AppRef,
    pub feature: String,
    pub source: PreviewSource,
    pub panels: Vec<PreviewPanel>,
    pub storage: Option<Value>,
    /// `tests/acceptance.json` of the draft, when it has one: it may carry UI fixtures.
    pub acceptance: Option<Value>,
    pub environments: Vec<String>,
    pub environment: Option<String>,
    pub contract: Option<PreviewContract>,
}

/// `GET …/features/{feature}/drafts/{revision}/preview?environment=`: the draft's UI trees,
/// rendered in the browser with the shared renderer against synthetic fixtures. Nothing here
/// reaches a host or live data.
pub async fn show(
    user: Authenticated<User>,
    Params((org, app, slug, revision)): Params<(String, String, String, i64)>,
    Query(query): Query<PreviewQuery>,
) -> laravel::Result<Page> {
    let (member, organization) = web::member(&user, &org).await?;
    let application = member.application(&app).await?;
    let feature = drafts::find_feature(&application, &slug).await?.or_not_found()?;
    let draft = drafts::revision(&feature, revision).await?.or_not_found()?;
    let files = drafts::files(&draft).await?;
    let parse = |path: &str| {
        files
            .get(path)
            .and_then(|text| serde_json::from_str::<Value>(text).ok())
    };

    let manifest = parse("feature.json").unwrap_or(Value::Null);
    let panels = ui_paths(&manifest)
        .into_iter()
        .map(|(slot, path)| PreviewPanel {
            tree: parse(&path),
            slot,
            path,
        })
        .collect();
    let storage = manifest["storage"].as_str().and_then(parse);

    page(
        &member,
        &organization,
        &application,
        query.environment.as_deref(),
        Preview {
            feature: feature.slug,
            source: PreviewSource {
                kind: "draft",
                revision: Some(draft.revision),
                digest: draft.source_digest,
                version: manifest["version"].as_str().map(str::to_owned),
            },
            panels,
            storage,
            acceptance: parse("tests/acceptance.json"),
        },
    )
    .await
}

/// What a preview renders, from a draft or an artifact.
#[derive(Debug)]
pub struct Preview {
    pub feature: String,
    pub source: PreviewSource,
    pub panels: Vec<PreviewPanel>,
    pub storage: Option<Value>,
    pub acceptance: Option<Value>,
}

/// The manifest's `ui` map: slot → path (a template's string, or a built manifest's file ref).
pub fn ui_paths(manifest: &Value) -> BTreeMap<String, String> {
    manifest["ui"]
        .as_object()
        .into_iter()
        .flatten()
        .filter_map(|(slot, file)| {
            let path = file.as_str().or_else(|| file["path"].as_str())?;
            Some((slot.clone(), path.to_owned()))
        })
        .collect()
}

pub async fn page(
    member: &Member,
    organization: &Organization,
    application: &HostApplication,
    requested: Option<&str>,
    preview: Preview,
) -> laravel::Result<Page> {
    let environments = environments::list(application).await?;
    let chosen: Option<&Environment> = match requested {
        Some(name) => environments.iter().find(|environment| environment.name == name),
        None => environments
            .iter()
            .find(|environment| environment.active_contract_id.is_some()),
    };
    let contract = match chosen {
        Some(environment) => contracts::active(environment).await?.map(|contract| PreviewContract {
            digest: contract.digest,
            slots: contract.bundle["slots"].clone(),
            resources: contract.bundle["resources"].clone(),
            actions: contract.bundle["actions"].clone(),
            schemas: contract.bundle["schemas"].clone(),
        }),
        None => None,
    };

    console_nav::share(member).await?;
    Ok(inertia::render(
        "previews/Show",
        ShowProps {
            org: web::context(member, organization),
            app: AppRef::from(application),
            feature: preview.feature,
            source: preview.source,
            panels: preview.panels,
            storage: preview.storage,
            acceptance: preview.acceptance,
            environment: chosen.map(|environment| environment.name.clone()),
            environments: environments.into_iter().map(|environment| environment.name).collect(),
            contract,
        },
    ))
}
