use laravel::auth::Authenticated;
use laravel::inertia::{self, Page};
use laravel::prelude::*;
use laravel::str::Uuid;
use laravel::time::Timestamp;
use serde::Serialize;
use serde_json::{Map, Value, json};

use crate::actions::access::Trace;
use crate::actions::signatures::{self, SignatureSummary};
use crate::actions::{builds, releases};
use crate::http::handlers::console_nav;
use crate::http::handlers::features::{Evidence, evidence};
use crate::http::web::{self, AppRef, OrgContext};
use crate::models::{ArtifactFile, BuildStatus, ContractSnapshot, Environment, Feature, FeatureDraft, User};
use crate::support::errors::RegistryError;
use crate::support::names::Names;

#[laravel::input]
#[validate(authenticated)]
#[derive(Debug)]
pub struct NewBuild {
    #[validate(required, max_length(32))]
    environment: String,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BuildView {
    pub id: Uuid,
    pub state: BuildStatus,
    pub attempts: i64,
    pub max_attempts: i64,
    pub error: Option<String>,
    pub feature: Option<String>,
    pub revision: Option<i64>,
    pub environment: Option<String>,
    pub contract_digest: Option<String>,
    pub input_digest: Option<String>,
    pub worker_id: Option<String>,
    pub lease_expires_at: Option<Timestamp>,
    pub created_at: Timestamp,
    pub started_at: Option<Timestamp>,
    pub finished_at: Option<Timestamp>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ArtifactView {
    pub digest: String,
    pub version: String,
    pub source_digest: String,
    pub contract_digest: String,
    pub permissions: Names,
    pub collections: Names,
    pub hooks: Names,
    pub approved: bool,
    pub approved_at: Option<Timestamp>,
    /// Who signed the approval: envelope digest and key ids, never the signature bytes.
    pub signature: Option<SignatureSummary>,
    pub manifest: Value,
    pub files: Vec<ArtifactFile>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ShowProps {
    pub org: OrgContext,
    pub app: AppRef,
    pub build: BuildView,
    /// The worker's report with only its known members, bounded (contracts §3).
    pub report: Option<Value>,
    pub evidence: Evidence,
    pub artifact: Option<ArtifactView>,
}

/// `POST …/features/{feature}/drafts/{revision}/builds` (engineers and owners): queues a build of
/// that exact revision against the environment's active contract.
pub async fn store(
    user: Authenticated<User>,
    Params((org, app, feature, revision)): Params<(String, String, String, i64)>,
    Valid(form): Valid<NewBuild>,
) -> laravel::Result<Redirect> {
    let (member, _) = web::member(&user, &org).await?;
    let run = web::on_field(
        builds::queue(&member, &Trace::new(), &app, &feature, revision, &form.environment).await,
        "environment",
    )?;
    inertia::flash(
        "toast",
        format!("Build {} is {}.", short(run.id), state_label(run.status)),
    )?;
    Ok(Redirect::to(format!("/orgs/{org}/apps/{app}/builds/{}", run.id)))
}

/// `GET /orgs/{org}/apps/{app}/builds/{build}`: stages, diagnostics, tests and the artifact.
pub async fn show(
    user: Authenticated<User>,
    Params((org, app, id)): Params<(String, String, Uuid)>,
) -> laravel::Result<Page> {
    let (member, organization) = web::member(&user, &org).await?;
    let application = member.application(&app).await?;
    let run = builds::find(&member, id).await?;
    if run.application_id != application.id {
        return Err(RegistryError::not_found());
    }

    let feature = match run.feature_id {
        Some(id) => Feature::find(id).await?,
        None => None,
    };
    let draft = match run.draft_id {
        Some(id) => FeatureDraft::find(id).await?,
        None => None,
    };
    let environment = match run.environment_id {
        Some(id) => Environment::find(id).await?,
        None => None,
    };
    let contract = match run.contract_snapshot_id {
        Some(id) => ContractSnapshot::find(id).await?,
        None => None,
    };
    let report = builds::report(&run).await?;
    let artifact = match &run.artifact_digest {
        Some(digest) => releases::artifact(&member, application.id, digest).await?,
        None => None,
    };
    let artifact = match artifact {
        Some(artifact) => Some(ArtifactView {
            files: releases::files(&artifact).await?,
            signature: match &artifact.envelope_digest {
                Some(envelope) => Some(signatures::summary(envelope).await?),
                None => None,
            },
            permissions: artifact.requested_permissions(),
            hooks: artifact.hooks(),
            approved: artifact.is_approved(),
            approved_at: artifact.approved_at,
            digest: artifact.digest,
            version: artifact.version,
            source_digest: artifact.source_digest,
            contract_digest: artifact.contract_digest,
            collections: artifact.collections,
            manifest: artifact.manifest,
        }),
        None => None,
    };

    console_nav::share(&member).await?;
    Ok(inertia::render(
        "builds/Show",
        ShowProps {
            org: web::context(&member, &organization),
            app: AppRef::from(&application),
            evidence: evidence(report.as_ref()),
            report: report.as_ref().map(sanitize_report),
            artifact,
            build: BuildView {
                id: run.id,
                state: run.status,
                attempts: run.attempts,
                max_attempts: run.max_attempts,
                error: run.error,
                feature: feature.map(|feature| feature.slug),
                revision: draft.map(|draft| draft.revision),
                environment: environment.map(|environment| environment.name),
                contract_digest: contract.map(|contract| contract.digest),
                input_digest: run.input_digest,
                worker_id: run.worker_id,
                lease_expires_at: run.lease_expires_at,
                created_at: run.created_at,
                started_at: run.started_at,
                finished_at: run.finished_at,
            },
        },
    ))
}

const MAX_ENTRIES: usize = 500;
const MAX_TEXT: usize = 2_000;
const MAX_FIXTURE_BYTES: usize = 4_096;

/// Keeps the report members the page shows, with bounded counts and strings. The worker
/// already sanitizes diagnostics; this keeps an oversized or unexpected report from reaching
/// the browser whole.
fn sanitize_report(report: &Value) -> Value {
    let text = |value: &Value| match value.as_str() {
        Some(text) => Value::String(text.chars().take(MAX_TEXT).collect()),
        None => Value::Null,
    };
    let fixture = |value: &Value| match serde_json::to_vec(value) {
        Ok(bytes) if bytes.len() <= MAX_FIXTURE_BYTES => value.clone(),
        _ => json!("[too large to show]"),
    };
    let list = |key: &str, pick: &dyn Fn(&Value) -> Value| -> Value {
        Value::Array(
            report[key]
                .as_array()
                .map(Vec::as_slice)
                .unwrap_or_default()
                .iter()
                .take(MAX_ENTRIES)
                .map(pick)
                .collect(),
        )
    };

    let mut out = Map::new();
    out.insert("outcome".into(), text(&report["outcome"]));
    out.insert(
        "reproducible".into(),
        report["reproducible"].as_bool().map_or(Value::Null, Value::Bool),
    );
    out.insert(
        "stages".into(),
        list("stages", &|stage| {
            json!({
                "name": text(&stage["name"]),
                "outcome": text(&stage["outcome"]),
                "durationMs": stage["durationMs"].as_u64(),
            })
        }),
    );
    out.insert(
        "diagnostics".into(),
        list("diagnostics", &|diagnostic| {
            json!({
                "severity": text(&diagnostic["severity"]),
                "file": text(&diagnostic["file"]),
                "line": diagnostic["line"].as_u64(),
                "code": text(&diagnostic["code"]),
                "message": text(&diagnostic["message"]),
            })
        }),
    );
    out.insert(
        "tests".into(),
        list("tests", &|test| {
            json!({
                "name": text(&test["name"]),
                "outcome": text(&test["outcome"]),
                "expected": fixture(&test["expected"]),
                "actual": fixture(&test["actual"]),
            })
        }),
    );
    Value::Object(out)
}

fn short(id: Uuid) -> String {
    id.simple().to_string().chars().take(8).collect()
}

fn state_label(state: BuildStatus) -> &'static str {
    match state {
        BuildStatus::Queued => "queued",
        BuildStatus::Leased | BuildStatus::Running => "running",
        BuildStatus::Succeeded => "already built",
        BuildStatus::Failed => "failed",
        BuildStatus::Cancelled => "cancelled",
        BuildStatus::Expired => "expired",
    }
}
