//! Studio draft builds (ADR-0024): the exact saved draft is built in its tenant's scope, offered
//! to that tenant only, requested and approved through the publication flow with its origin bound,
//! and a refined draft, a changed installation or a policy change makes a stale approval.

#![allow(clippy::unwrap_used)]

mod support;

use app::actions::access::{Member, Trace};
use app::actions::studio;
use app::models::{Artifact, Installation, StudioCandidate};
use laravel::storage;
use laravel::testing::prelude::*;
use serde_json::Value;
use support::candidates::*;
use support::studio::{declared, session};
use support::*;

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
