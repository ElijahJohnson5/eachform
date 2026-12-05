//! Refining a revision published from Studio (ADR-0025): a new conversation starts from the
//! installed artifact's checked lineage (the saved plan its draft build was made from), selected
//! by the installed artifact only; a missing or mismatched lineage, or a plan pinned to another
//! catalog, refuses with a reason; a publish or restore while a conversation is open makes its
//! build and its request stale, naming the change.

#![allow(clippy::unwrap_used)]

mod support;

use app::models::{Installation, StudioConversationDraft};
use laravel::model::update;
use laravel::storage;
use laravel::testing::TestResponse;
use laravel::testing::prelude::*;
use serde_json::Value;
use support::candidates::*;
use support::studio::{declared, session};
use support::*;

const OTHER_CATALOG: &str = "sha256:3333333333333333333333333333333333333333333333333333333333333333";

async fn start(app: &Application, s: &Setup, catalog: &str) -> TestResponse {
    let token = session(app, &s.broker, "tenant-a").await;
    app.post("/api/v1/studio/conversations")
        .token(&token)
        .json(json!({ "feature": FEATURE, "catalogDigest": catalog, "contractDigest": s.contract }))
        .await
}

/// Starts a conversation on the installed revision and makes it the setup's current one.
async fn refine(app: &Application, s: &mut Setup) -> Value {
    let started = start(app, s, CATALOG).await;
    started.assert_created();
    let view = started.json();
    s.conversation = view["id"].as_str().unwrap().to_owned();
    s.base = view["base"]["artifactDigest"].as_str().unwrap().to_owned();
    view
}

/// Saves draft turns up to `draft_version` (version `version`) and builds the last to a ready
/// offer; returns `(offer, artifact, plan digest)`.
async fn built_draft(app: &Application, s: &Setup, draft_version: i64, version: &str) -> (String, String, String) {
    let (built, _) = declared(version);
    let mut plan_digest = String::new();
    for turn in 0..draft_version {
        plan_digest = draft(app, s, turn, version, &built).await;
    }
    let (offer, artifact) = ready(app, s, draft_version, &plan_digest, version).await;
    (offer, artifact, plan_digest)
}

async fn binding(app: &Application, s: &Setup, offer: &str) -> String {
    preview(app, s, offer).await["binding"]["digest"]
        .as_str()
        .unwrap()
        .to_owned()
}

/// Requests and approves a ready offer; returns the request id.
async fn publish(app: &Application, s: &Setup, offer: &str, artifact: &str) -> String {
    let binding = binding(app, s, offer).await;
    let id = ask(app, s, "tenant-a", offer, &binding).await.json()["id"]
        .as_str()
        .unwrap()
        .to_owned();
    approve_request(app, s, &id, artifact, &binding).await.assert_ok();
    id
}

/// The tenant restores `target`; the publish policy (Review everything here) sends it to a
/// provider, who approves it by id. Returns the tenant's response.
async fn restore(app: &Application, s: &Setup, target: &str, expected: &str) -> TestResponse {
    let token = session(app, &s.broker, "tenant-a").await;
    let asked = app
        .post(format!("/api/v1/studio/features/{FEATURE}/rollback"))
        .token(&token)
        .json(json!({ "targetArtifactDigest": target, "expectedArtifactDigest": expected }))
        .await;
    if asked.json()["state"] == "awaiting_approval" {
        let id = asked.json()["id"].as_str().unwrap().to_owned();
        app.post(s.fx.env_url(&format!("/reviews/{id}/approve")))
            .token(&s.fx.publisher_token)
            .await
            .assert_ok();
    }
    asked
}

async fn saved_draft(conversation: &str, version: i64) -> StudioConversationDraft {
    let id: laravel::str::Uuid = conversation.parse().unwrap();
    StudioConversationDraft::query()
        .filter(StudioConversationDraft::conversation_id.eq(id) & StudioConversationDraft::version.eq(version))
        .first()
        .await
        .unwrap()
        .unwrap()
}

#[laravel::test]
async fn a_studio_published_revision_is_refined_from_its_checked_lineage(app: Application) -> laravel::Result<()> {
    let _disk = storage::fake("s3")?;
    let mut s = setup(&app).await;
    let first = s.conversation.clone();
    let (built, _) = declared("1.1.0");
    let (offer, artifact, plan_digest) = built_draft(&app, &s, 1, "1.1.0").await;
    publish(&app, &s, &offer, &artifact).await;

    // A fresh conversation starts from the installed Studio revision and its saved plan.
    let view = refine(&app, &mut s).await;
    assert_eq!(view["base"]["artifactDigest"], artifact);
    assert_eq!(view["base"]["manifestDigest"], json!(manifest_digest(&built)));
    assert_eq!(
        view["base"]["origin"],
        json!({
            "kind": "studio_draft",
            "conversation": first,
            "draftVersion": 1,
            "planDigest": plan_digest,
            "manifestDigest": manifest_digest(&built),
        })
    );
    assert_eq!(view["base"]["plan"], plan(&s.contract, "1.1.0"));
    assert_eq!(view["base"]["problem"], Value::Null);
    assert!(view["base"]["installedAt"].is_string());
    assert_eq!(
        view["installed"],
        json!({
            "artifactDigest": artifact,
            "version": "1.1.0",
            "origin": { "kind": "studio_draft", "draftVersion": 1 },
            "cause": "published",
        })
    );

    // Its draft builds on that base, and its build's origin names it; a second publish.
    let (offer2, artifact2, plan2) = built_draft(&app, &s, 2, "1.2.0").await;
    let package = preview(&app, &s, &offer2).await;
    assert_eq!(package["binding"]["document"]["origin"]["base"], artifact);
    assert_eq!(package["binding"]["document"]["origin"]["plan"], plan2);
    publish(&app, &s, &offer2, &artifact2).await;
    let view = refine(&app, &mut s).await;
    assert_eq!(view["base"]["origin"]["draftVersion"], 2);
    assert_eq!(view["base"]["origin"]["planDigest"], plan2);
    assert_eq!(view["base"]["plan"], plan(&s.contract, "1.2.0"));

    // Restoring the first Studio revision restores its lineage as the next base.
    restore(&app, &s, &artifact, &artifact2)
        .await
        .assert_created()
        .assert_json(json!({ "kind": "rollback" }));
    let view = refine(&app, &mut s).await;
    assert_eq!(view["base"]["artifactDigest"], artifact);
    assert_eq!(view["base"]["origin"]["conversation"], first);
    assert_eq!(view["base"]["origin"]["planDigest"], plan_digest);
    assert_eq!(view["installed"]["cause"], "restored");
    let token = session(&app, &s.broker, "tenant-a").await;
    let features = app.get("/api/v1/studio/features").token(&token).await.json();
    let history = &features["features"][0]["history"];
    assert_eq!(history[0]["artifactDigest"], artifact);
    assert_eq!(
        history[0]["origin"],
        json!({ "kind": "studio_draft", "draftVersion": 1 })
    );
    assert_eq!(
        history[1]["origin"],
        json!({ "kind": "studio_draft", "draftVersion": 2 })
    );
    assert_eq!(history[2]["origin"], Value::Null);

    // Another tenant cannot read it.
    let token = session(&app, &s.broker, "tenant-b").await;
    app.get(format!("/api/v1/studio/conversations/{}", s.conversation))
        .token(&token)
        .await
        .assert_not_found()
        .assert_json(json!({ "error": "not_found" }));
    Ok(())
}

#[laravel::test]
async fn a_missing_or_mismatched_lineage_or_other_pins_refuse_and_change_nothing(
    app: Application,
) -> laravel::Result<()> {
    let _disk = storage::fake("s3")?;
    let mut s = setup(&app).await;
    let first = s.conversation.clone();
    let (offer, artifact, _) = built_draft(&app, &s, 1, "1.1.0").await;
    publish(&app, &s, &offer, &artifact).await;
    let installed = Installation::query().first().await?.unwrap().artifact_id;

    let pins = start(&app, &s, OTHER_CATALOG).await;
    pins.assert_status(409).assert_json(json!({
        "code": "base_pins_changed",
        "message": "Revision 1.1.0 (your Studio draft 1) of installation-compliance was written for an earlier version of what FieldOps offers features, so Studio cannot refine it as it is. Nothing was changed and it keeps running. Ask your FieldOps provider for a revision of the current version, or restore one, then start a new conversation.",
    }));

    let mut saved = saved_draft(&first, 1).await;
    let original = saved.plan.clone();
    let mut tampered = original.clone();
    tampered["feature"]["version"] = json!("1.1.1");
    update!(saved { plan: tampered.clone() }).await?;
    start(&app, &s, CATALOG).await.assert_status(409).assert_json(json!({
        "code": "base_mismatch",
        "message": "Studio cannot refine revision 1.1.0 (your Studio draft 1) of installation-compliance: the saved plan of your Studio draft 1 does not match the installed build (plan digest). Nothing was changed and your installed revision keeps running. Studio does not rebuild or move a revision by itself; ask your FieldOps provider to check it.",
    }));
    update!(saved { plan: original.clone() }).await?;

    update!(saved { version: 99_i64 }).await?;
    start(&app, &s, CATALOG).await.assert_status(409).assert_json(json!({
        "code": "base_missing",
        "message": "Studio cannot refine revision 1.1.0 of installation-compliance: the saved plan of your Studio draft 1 is not on record. Nothing was changed and your installed revision keeps running. Restore a revision your provider published, or ask your FieldOps provider to publish this change as a revision, then start a new conversation.",
    }));
    update!(saved { version: 1_i64 }).await?;

    // A lineage that stops matching after the start shows as a problem and refuses turns.
    refine(&app, &mut s).await;
    update!(saved { plan: tampered }).await?;
    let view = conversation(&app, &s, "tenant-a").await.json();
    assert_eq!(view["base"]["plan"], Value::Null);
    assert_eq!(view["base"]["problem"]["code"], "base_mismatch");
    let (built, _) = declared("1.2.0");
    let token = session(&app, &s.broker, "tenant-a").await;
    app.post(format!("/api/v1/studio/conversations/{}/turns", s.conversation))
        .token(&token)
        .json(json!({
            "expectedVersion": 0,
            "baseArtifactDigest": s.base,
            "state": "previewing",
            "message": { "text": "A change" },
            "reply": { "kind": "draft", "body": { "summary": "Draft." } },
            "draft": {
                "plan": plan(&s.contract, "1.2.0"),
                "planDigest": digest(&canonical(&plan(&s.contract, "1.2.0"))),
                "manifestDigest": manifest_digest(&built),
                "briefDigest": BRIEF,
            },
        }))
        .await
        .assert_status(409)
        .assert_json(json!({ "code": "base_mismatch" }));
    update!(saved { plan: original }).await?;
    assert_eq!(Installation::query().first().await?.unwrap().artifact_id, installed);
    Ok(())
}

#[laravel::test]
async fn a_publish_or_restore_while_a_conversation_is_open_makes_it_stale(app: Application) -> laravel::Result<()> {
    let _disk = storage::fake("s3")?;
    let mut s = setup(&app).await;
    let (offer, artifact, _) = built_draft(&app, &s, 1, "1.1.0").await;
    publish(&app, &s, &offer, &artifact).await;

    // Two conversations on 1.1.0: the second one's draft is published while the third is open.
    refine(&app, &mut s).await;
    let (offer2, artifact2, _) = built_draft(&app, &s, 2, "1.2.0").await;
    let binding2 = binding(&app, &s, &offer2).await;
    let request2 = ask(&app, &s, "tenant-a", &offer2, &binding2).await.json()["id"]
        .as_str()
        .unwrap()
        .to_owned();
    refine(&app, &mut s).await;
    let (built3, source3) = declared("1.3.0");
    let plan3 = draft(&app, &s, 0, "1.3.0", &built3).await;
    approve_request(&app, &s, &request2, &artifact2, &binding2)
        .await
        .assert_ok();
    request_build(&app, &s, "tenant-a", build_body(&s, 1, &plan3, &built3, &source3))
        .await
        .assert_status(409)
        .assert_json(json!({
            "code": "stale_base",
            "message": "Your organization's installed installation-compliance changed after this draft was written from revision 1.1.0 (your Studio draft 1): revision 1.2.0 (your Studio draft 2) was published. Nothing was built; start a new conversation from the installed revision.",
        }));
    let (built4, _) = declared("1.4.0");
    let token = session(&app, &s.broker, "tenant-a").await;
    app.post(format!("/api/v1/studio/conversations/{}/turns", s.conversation))
        .token(&token)
        .json(json!({
            "expectedVersion": 1,
            "baseArtifactDigest": s.base,
            "state": "previewing",
            "message": { "text": "Another change" },
            "reply": { "kind": "draft", "body": { "summary": "Draft." } },
            "draft": {
                "plan": plan(&s.contract, "1.4.0"),
                "planDigest": digest(&canonical(&plan(&s.contract, "1.4.0"))),
                "manifestDigest": manifest_digest(&built4),
                "briefDigest": BRIEF,
            },
        }))
        .await
        .assert_status(409)
        .assert_json(json!({
            "code": "stale_base",
            "message": "Your organization's installed installation-compliance changed after this conversation started from revision 1.1.0 (your Studio draft 1): revision 1.2.0 (your Studio draft 2) was published. Nothing was changed; start a new conversation from the installed revision.",
        }));

    // A conversation on 1.2.0 builds a draft; restoring 1.1.0 makes its request stale.
    refine(&app, &mut s).await;
    let (offer4, _, _) = built_draft(&app, &s, 1, "1.3.0").await;
    let binding4 = binding(&app, &s, &offer4).await;
    restore(&app, &s, &artifact, &artifact2).await.assert_created();
    ask(&app, &s, "tenant-a", &offer4, &binding4)
        .await
        .assert_status(409)
        .assert_json(json!({
            "code": "stale_base",
            "message": "Your organization's installed installation-compliance changed after this draft was written from revision 1.2.0 (your Studio draft 2): revision 1.1.0 (your Studio draft 1) was restored. Start a new conversation from the installed revision.",
        }));
    let package = preview(&app, &s, &offer4).await;
    assert_eq!(package["binding"], Value::Null);
    assert_eq!(package["problem"]["code"], "stale_base");
    Ok(())
}
