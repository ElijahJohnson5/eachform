//! Studio draft builds (ADR-0024): the exact saved draft is built in its tenant's scope, offered
//! to that tenant only, requested and approved through the publication flow with its origin bound,
//! and a refined draft, a changed installation or a policy change makes a stale approval.

#![allow(clippy::unwrap_used)]

mod support;

use app::actions::access::{Member, Trace};
use app::actions::studio;
use app::models::{Artifact, Installation, StudioCandidate};
use laravel::storage;
use laravel::testing::TestResponse;
use laravel::testing::prelude::*;
use serde_json::Value;
use support::studio::{broker, declared, failed_report, session};
use support::*;

const PLAN: &str =
    include_str!("../../reference-field-service/eachform/plans/guards/installation-compliance.plan.json");
const CATALOG: &str = "sha256:1111111111111111111111111111111111111111111111111111111111111111";
const BRIEF: &str = "sha256:2222222222222222222222222222222222222222222222222222222222222222";

struct Setup {
    fx: Fixture,
    broker: String,
    contract: String,
    base: String,
    conversation: String,
}

fn plan(contract: &str, version: &str) -> Value {
    let mut plan: Value = serde_json::from_str(PLAN).unwrap();
    plan["pins"] = json!({ "catalog": CATALOG, "contract": contract });
    plan["feature"]["version"] = json!(version);
    plan
}

fn manifest_digest(built: &Built) -> String {
    digest(&built.files[0].1)
}

/// Saves a draft turn of `version` whose lowering is `built`; returns the plan digest.
async fn draft(app: &Application, s: &Setup, expected: i64, version: &str, built: &Built) -> String {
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

async fn setup(app: &Application) -> Setup {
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

fn build_body(s: &Setup, draft_version: i64, plan_digest: &str, built: &Built, source: &Value) -> Value {
    json!({
        "draftVersion": draft_version,
        "planDigest": plan_digest,
        "manifestDigest": manifest_digest(built),
        "baseArtifactDigest": s.base,
        "catalogDigest": CATALOG,
        "contractDigest": s.contract,
        "source": source,
        "fixtures": support::studio::fixtures(),
    })
}

async fn request_build(app: &Application, s: &Setup, tenant: &str, body: Value) -> TestResponse {
    let token = session(app, &s.broker, tenant).await;
    app.post(format!("/api/v1/studio/conversations/{}/candidates", s.conversation))
        .token(&token)
        .json(body)
        .await
}

/// The build worker leases the scoped run and completes it with `built` (or fails it).
async fn work(app: &Application, s: &Setup, version: &str, built: &Built, source: &Value, failure: Option<&str>) {
    let lease = lease(app, &s.fx).await;
    assert_eq!(&lease["source"], source);
    let run: laravel::str::Uuid = lease["buildRunId"].as_str().unwrap().parse().unwrap();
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

async fn conversation(app: &Application, s: &Setup, tenant: &str) -> TestResponse {
    let token = session(app, &s.broker, tenant).await;
    app.get(format!("/api/v1/studio/conversations/{}", s.conversation))
        .token(&token)
        .await
}

async fn preview(app: &Application, s: &Setup, offer: &str) -> Value {
    let token = session(app, &s.broker, "tenant-a").await;
    let response = app
        .get(format!("/api/v1/studio/offers/{offer}/preview"))
        .token(&token)
        .await;
    response.assert_ok();
    response.json()
}

async fn ask(app: &Application, s: &Setup, tenant: &str, offer: &str, binding: &str) -> TestResponse {
    let token = session(app, &s.broker, tenant).await;
    app.post(format!("/api/v1/studio/offers/{offer}/publication"))
        .token(&token)
        .json(json!({ "bindingDigest": binding }))
        .await
}

async fn approve_request(app: &Application, s: &Setup, id: &str, artifact: &str, binding: &str) -> TestResponse {
    app.post(s.fx.env_url(&format!("/publication-requests/{id}/approve")))
        .token(&s.fx.publisher_token)
        .json(json!({ "artifactDigest": artifact, "bindingDigest": binding }))
        .await
}

/// Builds draft `draft_version` (version `version`) to a ready offer; returns `(offer, artifact)`.
async fn ready(app: &Application, s: &Setup, draft_version: i64, plan_digest: &str, version: &str) -> (String, String) {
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

#[laravel::test]
async fn a_saved_draft_is_built_for_its_tenant_reviewed_with_its_origin_and_approved_exactly(
    app: Application,
) -> laravel::Result<()> {
    let _disk = storage::fake("s3")?;
    let s = setup(&app).await;
    let (built, source) = declared("1.1.0");
    let plan_digest = draft(&app, &s, 0, "1.1.0", &built).await;

    // Another tenant cannot build it, even knowing the id; a stale draft version is refused.
    request_build(&app, &s, "tenant-b", build_body(&s, 1, &plan_digest, &built, &source))
        .await
        .assert_not_found();
    request_build(&app, &s, "tenant-a", build_body(&s, 2, &plan_digest, &built, &source))
        .await
        .assert_status(409)
        .assert_json(json!({ "code": "stale_draft" }));
    // A bundle that is not the draft's lowering (another manifest) is refused.
    let (other, other_source) = declared("1.2.0");
    let mut mismatch = build_body(&s, 1, &plan_digest, &built, &other_source);
    mismatch["manifestDigest"] = json!(manifest_digest(&built));
    request_build(&app, &s, "tenant-a", mismatch)
        .await
        .assert_status(409)
        .assert_json(json!({ "code": "invalid_candidate" }));
    assert_ne!(manifest_digest(&other), manifest_digest(&built));

    let requested = request_build(&app, &s, "tenant-a", build_body(&s, 1, &plan_digest, &built, &source)).await;
    requested.assert_created().assert_json(json!({
        "candidates": [{ "draftVersion": 1, "planDigest": plan_digest, "state": "building", "offer": null }],
    }));
    let candidate = requested.json()["candidates"][0]["id"].clone();
    // A duplicate request returns the same build.
    request_build(&app, &s, "tenant-a", build_body(&s, 1, &plan_digest, &built, &source))
        .await
        .assert_ok()
        .assert_json(json!({ "candidates": [{ "id": candidate }] }));
    assert_eq!(StudioCandidate::query().count().await?, 1);

    work(&app, &s, "1.1.0", &built, &source, None).await;
    let shown = conversation(&app, &s, "tenant-a").await.json();
    let built_candidate = &shown["candidates"][0];
    assert_eq!(built_candidate["state"], "ready");
    let offer = built_candidate["offer"].as_str().unwrap().to_owned();
    let artifact = built_candidate["artifactDigest"].as_str().unwrap().to_owned();
    let stored = Artifact::first_where(Artifact::digest.eq(artifact.as_str()))
        .await?
        .unwrap();
    assert!(stored.scope_tenant_id.is_some());
    assert!(!stored.is_approved());

    // The preview package binds the exact artifact and the draft it came from.
    let package = preview(&app, &s, &offer).await;
    assert_eq!(package["kind"], "tested_artifact");
    assert_eq!(package["offer"]["origin"]["draftVersion"], 1);
    let document = &package["binding"]["document"];
    assert_eq!(document["artifact"], artifact);
    assert_eq!(document["manifest"], json!(manifest_digest(&built)));
    assert_eq!(document["catalog"], CATALOG);
    assert_eq!(
        document["origin"],
        json!({
            "kind": "studio_draft",
            "conversation": s.conversation,
            "draft": 1,
            "plan": plan_digest,
            "planManifest": manifest_digest(&built),
            "base": s.base,
        })
    );
    assert_eq!(document["draft"], json!({ "version": 1, "plan": plan_digest }));
    assert_eq!(document["policy"], json!({ "studio": "enabled" }));
    let binding = package["binding"]["digest"].as_str().unwrap().to_owned();

    // Another tenant sees nothing of it: not in its features, not its preview, not a request.
    let token = session(&app, &s.broker, "tenant-b").await;
    let features = app.get("/api/v1/studio/features").token(&token).await;
    assert_eq!(features.json()["features"], json!([]));
    let token = session(&app, &s.broker, "tenant-b").await;
    app.get(format!("/api/v1/studio/offers/{offer}/preview"))
        .token(&token)
        .await
        .assert_not_found();
    ask(&app, &s, "tenant-b", &offer, &binding).await.assert_not_found();
    // The provider cannot offer it to everyone or install it for another tenant.
    app.post(s.fx.env_url("/studio-offers"))
        .token(&s.fx.engineer_token)
        .json(json!({ "buildId": stored.build_run_id, "artifactDigest": artifact, "fixtures": support::studio::fixtures() }))
        .await
        .assert_not_found();

    let created = ask(&app, &s, "tenant-a", &offer, &binding).await;
    created
        .assert_created()
        .assert_json(json!({ "state": "awaiting_approval" }));
    let id = created.json()["id"].as_str().unwrap().to_owned();
    ask(&app, &s, "tenant-a", &offer, &binding)
        .await
        .assert_created()
        .assert_json(json!({ "id": id }));
    let listed = app
        .get(s.fx.env_url("/publication-requests"))
        .token(&s.fx.publisher_token)
        .await;
    listed.assert_ok();
    assert_eq!(listed.json()["requests"][0]["origin"], "studio_draft");
    // A Studio session cannot approve or install.
    let token = session(&app, &s.broker, "tenant-a").await;
    app.post(s.fx.env_url(&format!("/publication-requests/{id}/approve")))
        .token(&token)
        .json(json!({ "artifactDigest": artifact, "bindingDigest": binding }))
        .await
        .assert_unauthorized();
    // The installed revision is unchanged while the request waits.
    let installation = Installation::query().first().await?.unwrap();
    assert_ne!(installation.artifact_id, stored.id);

    approve_request(&app, &s, &id, &artifact, &binding)
        .await
        .assert_ok()
        .assert_json(json!({ "state": "approved" }));
    let installation = Installation::query().first().await?.unwrap();
    assert_eq!(installation.artifact_id, stored.id);
    // Signed now, and still only for tenant A.
    app.put(s.fx.installation_url("tenant-b", ""))
        .token(&s.fx.publisher_token)
        .json(json!({ "artifactDigest": artifact, "grants": ["jobs.read"], "collections": ["inspections"] }))
        .await
        .assert_status(422);
    Ok(())
}

#[laravel::test]
async fn a_refined_draft_a_changed_base_or_a_policy_change_makes_the_approval_stale(
    app: Application,
) -> laravel::Result<()> {
    let _disk = storage::fake("s3")?;
    let s = setup(&app).await;
    let (built, _) = declared("1.1.0");
    let plan_digest = draft(&app, &s, 0, "1.1.0", &built).await;
    let (offer, artifact) = ready(&app, &s, 1, &plan_digest, "1.1.0").await;
    let binding = preview(&app, &s, &offer).await["binding"]["digest"]
        .as_str()
        .unwrap()
        .to_owned();

    // Policy: the provider turns Studio off for the tenant.
    let id = ask(&app, &s, "tenant-a", &offer, &binding).await.json()["id"]
        .as_str()
        .unwrap()
        .to_owned();
    let owner = Member::of(&s.fx.owner, s.fx.organization.id).await?;
    let app_slug = s.fx.application.slug.clone();
    let env = s.fx.environment.name.clone();
    studio::set_eligibility(&owner, &Trace::new(), &app_slug, &env, "tenant-a", false).await?;
    let stale = approve_request(&app, &s, &id, &artifact, &binding).await;
    stale.assert_status(409).assert_json(json!({
        "code": "stale_approval",
        "message": "This request is out of date and cannot be approved. Changed since the request: policy. The tenant must review and request it again.",
    }));
    studio::set_eligibility(&owner, &Trace::new(), &app_slug, &env, "tenant-a", true).await?;

    // Base: the provider disables the installed revision.
    let id = ask(&app, &s, "tenant-a", &offer, &binding).await.json()["id"]
        .as_str()
        .unwrap()
        .to_owned();
    app.post(s.fx.installation_url("tenant-a", "/disable"))
        .token(&s.fx.publisher_token)
        .json(json!({ "reason": "incident" }))
        .await
        .assert_ok();
    approve_request(&app, &s, &id, &artifact, &binding)
        .await
        .assert_status(409)
        .assert_json(json!({ "message": "This request is out of date and cannot be approved. Changed since the request: base. The tenant must review and request it again." }));
    // While the base is off, the build cannot be requested at all.
    ask(&app, &s, "tenant-a", &offer, &binding)
        .await
        .assert_status(409)
        .assert_json(json!({ "code": "stale_base" }));
    install(&app, &s.fx, "tenant-a", &s.base).await.assert_ok();

    // Draft: the admin refines after asking.
    let id = ask(&app, &s, "tenant-a", &offer, &binding).await.json()["id"]
        .as_str()
        .unwrap()
        .to_owned();
    let (refined, _) = declared("1.2.0");
    draft(&app, &s, 1, "1.2.0", &refined).await;
    approve_request(&app, &s, &id, &artifact, &binding)
        .await
        .assert_status(409)
        .assert_json(json!({ "message": "This request is out of date and cannot be approved. Changed since the request: draft. The tenant must review and request it again." }));
    let package = preview(&app, &s, &offer).await;
    assert_eq!(package["binding"], Value::Null);
    assert_eq!(package["problem"]["code"], "stale_draft");
    Ok(())
}

#[laravel::test]
async fn a_failed_build_is_shown_with_its_reason_and_may_be_requested_again(app: Application) -> laravel::Result<()> {
    let _disk = storage::fake("s3")?;
    let s = setup(&app).await;
    let (built, source) = declared("1.1.0");
    let plan_digest = draft(&app, &s, 0, "1.1.0", &built).await;
    request_build(&app, &s, "tenant-a", build_body(&s, 1, &plan_digest, &built, &source))
        .await
        .assert_created();
    work(&app, &s, "1.1.0", &built, &source, Some("pages/a.json is not pinned")).await;
    let shown = conversation(&app, &s, "tenant-a").await;
    shown.assert_ok().assert_json(json!({
        "candidates": [{
            "state": "failed",
            "code": "build_failed",
            "offer": null,
            "reason": "The build of draft 1 failed: pages/a.json is not pinned (manifest.invalid). Nothing was offered or installed; change the draft and build it again.",
        }],
    }));
    request_build(&app, &s, "tenant-a", build_body(&s, 1, &plan_digest, &built, &source))
        .await
        .assert_created();
    assert_eq!(StudioCandidate::query().count().await?, 2);
    Ok(())
}

#[laravel::test]
async fn sample_data_the_build_rejects_fails_the_candidate(app: Application) -> laravel::Result<()> {
    let _disk = storage::fake("s3")?;
    let s = setup(&app).await;
    let (built, source) = declared("1.1.0");
    let plan_digest = draft(&app, &s, 0, "1.1.0", &built).await;
    let mut body = build_body(&s, 1, &plan_digest, &built, &source);
    body["fixtures"]["records"]["inspections"][0]["body"]["panelsSecured"] = json!("yes");
    request_build(&app, &s, "tenant-a", body).await.assert_created();
    work(&app, &s, "1.1.0", &built, &source, None).await;
    let shown = conversation(&app, &s, "tenant-a").await.json();
    assert_eq!(shown["candidates"][0]["state"], "failed");
    assert_eq!(shown["candidates"][0]["code"], "fixtures_rejected");
    assert!(
        shown["candidates"][0]["reason"]
            .as_str()
            .unwrap()
            .contains("does not accept FieldOps' sample data")
    );
    Ok(())
}
