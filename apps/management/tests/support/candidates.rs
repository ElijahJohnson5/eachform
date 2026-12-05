//! Studio draft build helpers (ADR-0024): a tenant-A conversation on an installed 1.0.0, saved
//! draft turns, build requests, the build worker completing a scoped run, previews, requests and
//! approvals.

use laravel::testing::TestResponse;
use serde_json::Value;

use super::studio::{broker, declared, failed_report, fixtures, session};
use super::*;

pub const PLAN: &str =
    include_str!("../../../reference-field-service/eachform/plans/guards/installation-compliance.plan.json");
pub const CATALOG: &str = "sha256:1111111111111111111111111111111111111111111111111111111111111111";
pub const BRIEF: &str = "sha256:2222222222222222222222222222222222222222222222222222222222222222";

pub struct Setup {
    pub fx: Fixture,
    pub broker: String,
    pub contract: String,
    pub base: String,
    pub conversation: String,
}

pub fn plan(contract: &str, version: &str) -> Value {
    let mut plan: Value = serde_json::from_str(PLAN).unwrap();
    plan["pins"] = json!({ "catalog": CATALOG, "contract": contract });
    plan["feature"]["version"] = json!(version);
    plan
}

pub fn manifest_digest(built: &Built) -> String {
    digest(&built.files[0].1)
}

/// Saves a draft turn of `version` whose lowering is `built`; returns the plan digest.
pub async fn draft(app: &Application, s: &Setup, expected: i64, version: &str, built: &Built) -> String {
    let plan = plan(&s.contract, version);
    let plan_digest = digest(&canonical(&plan));
    let token = session(app, &s.broker, "tenant-a").await;
    app.post(format!("/api/v1/studio/conversations/{}/turns", s.conversation))
        .token(&token)
        .json(json!({
            "expectedVersion": expected,
            "baseArtifactDigest": s.base,
            "state": "previewing",
            "message": { "text": "A change" },
            "reply": { "kind": "draft", "body": { "summary": "Draft." } },
            "draft": {
                "plan": plan,
                "planDigest": plan_digest,
                "manifestDigest": manifest_digest(built),
                "briefDigest": BRIEF,
            },
        }))
        .await
        .assert_created();
    plan_digest
}

pub async fn setup(app: &Application) -> Setup {
    let fx = fixture().await;
    let broker = broker(&fx, &["tenant-a", "tenant-b"]).await;
    let (contract, _, base) = approved_artifact(app, &fx, "1.0.0").await;
    install(app, &fx, "tenant-a", &base).await.assert_ok();
    let token = session(app, &broker, "tenant-a").await;
    let started = app
        .post("/api/v1/studio/conversations")
        .token(&token)
        .json(json!({ "feature": FEATURE, "catalogDigest": CATALOG, "contractDigest": contract }))
        .await;
    started.assert_created();
    let conversation = started.json()["id"].as_str().unwrap().to_owned();
    Setup {
        fx,
        broker,
        contract,
        base,
        conversation,
    }
}

pub fn build_body(s: &Setup, draft_version: i64, plan_digest: &str, built: &Built, source: &Value) -> Value {
    json!({
        "draftVersion": draft_version,
        "planDigest": plan_digest,
        "manifestDigest": manifest_digest(built),
        "baseArtifactDigest": s.base,
        "catalogDigest": CATALOG,
        "contractDigest": s.contract,
        "source": source,
        "fixtures": fixtures(),
    })
}

pub async fn request_build(app: &Application, s: &Setup, tenant: &str, body: Value) -> TestResponse {
    let token = session(app, &s.broker, tenant).await;
    app.post(format!("/api/v1/studio/conversations/{}/candidates", s.conversation))
        .token(&token)
        .json(body)
        .await
}

/// The build worker leases the scoped run and completes it with `built` (or fails it).
pub async fn work(app: &Application, s: &Setup, version: &str, built: &Built, source: &Value, failure: Option<&str>) {
    let lease = lease(app, &s.fx).await;
    assert_eq!(&lease["source"], source);
    let run: Uuid = lease["buildRunId"].as_str().unwrap().parse().unwrap();
    let token = lease["leaseToken"].as_str().unwrap().to_owned();
    let source_digest = digest(&canonical(source));
    if let Some(message) = failure {
        let report = failed_report("manifest.invalid", message);
        upload(app, &s.fx, run, &token, &report).await.assert_no_content();
        let report_ref = json!({ "digest": digest(&report), "size": report.len() });
        complete(
            app,
            &s.fx,
            run,
            json!({ "leaseToken": token, "outcome": "failed", "report": report_ref }),
        )
        .await
        .assert_no_content();
        return;
    }
    built.upload(app, &s.fx, run, &token).await;
    let descriptor = built.descriptor(&s.fx, version, run, &source_digest, &s.contract);
    complete(
        app,
        &s.fx,
        run,
        json!({ "leaseToken": token, "outcome": "succeeded", "descriptor": descriptor, "report": built.report_ref() }),
    )
    .await
    .assert_no_content();
}

pub async fn conversation(app: &Application, s: &Setup, tenant: &str) -> TestResponse {
    let token = session(app, &s.broker, tenant).await;
    app.get(format!("/api/v1/studio/conversations/{}", s.conversation))
        .token(&token)
        .await
}

pub async fn preview(app: &Application, s: &Setup, offer: &str) -> Value {
    let token = session(app, &s.broker, "tenant-a").await;
    let response = app
        .get(format!("/api/v1/studio/offers/{offer}/preview"))
        .token(&token)
        .await;
    response.assert_ok();
    response.json()
}

pub async fn ask(app: &Application, s: &Setup, tenant: &str, offer: &str, binding: &str) -> TestResponse {
    let token = session(app, &s.broker, tenant).await;
    app.post(format!("/api/v1/studio/offers/{offer}/publication"))
        .token(&token)
        .json(json!({ "bindingDigest": binding }))
        .await
}

pub async fn approve_request(app: &Application, s: &Setup, id: &str, artifact: &str, binding: &str) -> TestResponse {
    app.post(s.fx.env_url(&format!("/publication-requests/{id}/approve")))
        .token(&s.fx.publisher_token)
        .json(json!({ "artifactDigest": artifact, "bindingDigest": binding }))
        .await
}

/// Builds draft `draft_version` (version `version`) to a ready offer; returns `(offer, artifact)`.
pub async fn ready(
    app: &Application,
    s: &Setup,
    draft_version: i64,
    plan_digest: &str,
    version: &str,
) -> (String, String) {
    let (built, source) = declared(version);
    request_build(
        app,
        s,
        "tenant-a",
        build_body(s, draft_version, plan_digest, &built, &source),
    )
    .await
    .assert_created();
    work(app, s, version, &built, &source, None).await;
    let shown = conversation(app, s, "tenant-a").await.json();
    let candidate = &shown["candidates"][0];
    assert_eq!(candidate["state"], "ready", "{candidate}");
    (
        candidate["offer"].as_str().unwrap().to_owned(),
        candidate["artifactDigest"].as_str().unwrap().to_owned(),
    )
}
