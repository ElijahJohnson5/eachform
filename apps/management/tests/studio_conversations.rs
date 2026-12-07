//! Studio authoring conversations (ADR-0023): tenant-scoped, pinned to the installed base revision
//! and the catalog and contract, saved with compare-and-set, bounded, and never installed.

#![allow(clippy::unwrap_used)]

mod support;

use app::models::{Installation, StudioConversationDraft};
use laravel::storage;
use laravel::testing::TestResponse;
use laravel::testing::prelude::*;
use serde_json::Value;
use support::studio::{broker, session};
use support::*;

const PLAN: &str =
    include_str!("../../reference-field-service/eachform/plans/guards/installation-compliance.plan.json");
const CATALOG: &str = "sha256:1111111111111111111111111111111111111111111111111111111111111111";
const BRIEF: &str = "sha256:2222222222222222222222222222222222222222222222222222222222222222";
const MANIFEST: &str = "sha256:3333333333333333333333333333333333333333333333333333333333333333";

struct Setup {
    fx: Fixture,
    broker: String,
    contract: String,
    artifact: String,
}

async fn setup(app: &Application) -> Setup {
    let fx = fixture().await;
    let broker = broker(&fx, &["tenant-a", "tenant-b"]).await;
    let (contract, _, artifact) = approved_artifact(app, &fx, "1.0.0").await;
    install(app, &fx, "tenant-a", &artifact).await.assert_ok();
    Setup {
        fx,
        broker,
        contract,
        artifact,
    }
}

async fn start(app: &Application, s: &Setup, tenant: &str, contract: &str) -> TestResponse {
    let token = session(app, &s.broker, tenant).await;
    app.post("/api/v1/studio/conversations")
        .token(&token)
        .json(json!({ "feature": FEATURE, "catalogDigest": CATALOG, "contractDigest": contract }))
        .await
}

async fn turn(app: &Application, s: &Setup, tenant: &str, id: &str, body: Value) -> TestResponse {
    let token = session(app, &s.broker, tenant).await;
    app.post(format!("/api/v1/studio/conversations/{id}/turns"))
        .token(&token)
        .json(body)
        .await
}

fn clarification(version: i64, base: &str) -> Value {
    json!({
        "expectedVersion": version,
        "baseArtifactDigest": base,
        "state": "clarifying",
        "message": { "text": "A page for the shop leads" },
        "reply": { "kind": "clarification", "body": { "question": "Which role?" } },
        "draft": null,
    })
}

fn plan(contract: &str) -> Value {
    let mut plan: Value = serde_json::from_str(PLAN).unwrap();
    plan["pins"] = json!({ "catalog": CATALOG, "contract": contract });
    plan
}

fn drafted(version: i64, base: &str, plan: &Value) -> Value {
    json!({
        "expectedVersion": version,
        "baseArtifactDigest": base,
        "state": "previewing",
        "message": { "text": "supervisor" },
        "reply": { "kind": "draft", "body": { "summary": "Draft." } },
        "draft": {
            "plan": plan,
            "planDigest": digest(&canonical(plan)),
            "manifestDigest": MANIFEST,
            "briefDigest": BRIEF,
        },
    })
}

#[laravel::test]
async fn a_conversation_is_pinned_saved_with_compare_and_set_and_scoped_to_its_tenant(
    app: Application,
) -> laravel::Result<()> {
    let _disk = storage::fake("s3")?;
    let s = setup(&app).await;
    let created = start(&app, &s, "tenant-a", &s.contract).await;
    created.assert_created().assert_json(json!({
        "tenant": "tenant-a",
        "feature": FEATURE,
        "version": 0,
        "state": "open",
        "base": { "version": "1.0.0", "artifactDigest": s.artifact },
        "installed": { "artifactDigest": s.artifact },
        "pins": { "catalog": CATALOG, "contract": s.contract },
        "maxAuthorTurns": 20,
        "turns": [],
        "draft": null,
    }));
    let id = created.json()["id"].as_str().unwrap().to_owned();

    // Another tenant cannot read or continue it, and has nothing installed to start from.
    let token = session(&app, &s.broker, "tenant-b").await;
    app.get(format!("/api/v1/studio/conversations/{id}"))
        .token(&token)
        .await
        .assert_not_found();
    turn(&app, &s, "tenant-b", &id, clarification(0, &s.artifact))
        .await
        .assert_not_found();
    start(&app, &s, "tenant-b", &s.contract)
        .await
        .assert_status(409)
        .assert_json(json!({ "code": "not_installed" }));
    start(&app, &s, "tenant-a", CATALOG)
        .await
        .assert_status(409)
        .assert_json(json!({ "code": "stale_contract" }));

    turn(&app, &s, "tenant-a", &id, clarification(0, &s.artifact))
        .await
        .assert_created()
        .assert_json(json!({ "version": 1, "state": "clarifying", "authorTurns": 1 }));
    // The same version again: another window already saved a turn.
    turn(&app, &s, "tenant-a", &id, clarification(0, &s.artifact))
        .await
        .assert_status(409)
        .assert_json(json!({ "code": "stale_draft" }));

    let saved = turn(&app, &s, "tenant-a", &id, drafted(1, &s.artifact, &plan(&s.contract))).await;
    saved.assert_created().assert_json(json!({
        "version": 2,
        "state": "previewing",
        "draft": { "version": 1, "manifestDigest": MANIFEST, "briefDigest": BRIEF },
    }));
    let turns = saved.json()["turns"].as_array().unwrap().clone();
    assert_eq!(
        turns.iter().map(|t| t["kind"].as_str().unwrap()).collect::<Vec<_>>(),
        ["message", "clarification", "message", "draft"]
    );
    assert_eq!(StudioConversationDraft::query().count().await?, 1);
    // A draft changes nothing installed.
    let installation = Installation::query().first().await?.or_abort(500)?;
    assert!(installation.previous_artifact_id.is_none());

    Ok(())
}

#[laravel::test]
async fn drafts_must_match_the_conversation_and_a_changed_base_is_refused(app: Application) -> laravel::Result<()> {
    let _disk = storage::fake("s3")?;
    let s = setup(&app).await;
    let id = start(&app, &s, "tenant-a", &s.contract).await.json()["id"]
        .as_str()
        .unwrap()
        .to_owned();

    let mut other_feature = plan(&s.contract);
    other_feature["feature"]["id"] = json!("equipment-management");
    let mut other_pins = plan(&s.contract);
    other_pins["pins"]["catalog"] = json!(BRIEF);
    let mut wrong_digest = drafted(0, &s.artifact, &plan(&s.contract));
    wrong_digest["draft"]["planDigest"] = json!(BRIEF);
    let mut not_a_plan = drafted(0, &s.artifact, &plan(&s.contract));
    not_a_plan["draft"]["plan"]["publish"] = json!(true);
    let mut draft_on_question = clarification(0, &s.artifact);
    draft_on_question["draft"] = drafted(0, &s.artifact, &plan(&s.contract))["draft"].clone();
    for body in [
        drafted(0, &s.artifact, &other_feature),
        drafted(0, &s.artifact, &other_pins),
        wrong_digest,
        not_a_plan,
        draft_on_question,
    ] {
        turn(&app, &s, "tenant-a", &id, body)
            .await
            .assert_status(409)
            .assert_json(json!({ "code": "invalid_draft" }));
    }

    app.post(s.fx.installation_url("tenant-a", "/disable"))
        .token(&s.fx.publisher_token)
        .json(json!({ "reason": "incident" }))
        .await
        .assert_ok();
    turn(&app, &s, "tenant-a", &id, clarification(0, &s.artifact))
        .await
        .assert_status(409)
        .assert_json(json!({ "code": "stale_base" }));
    let token = session(&app, &s.broker, "tenant-a").await;
    app.get(format!("/api/v1/studio/conversations/{id}"))
        .token(&token)
        .await
        .assert_ok()
        .assert_json(json!({ "version": 0, "installed": null }));

    Ok(())
}

#[laravel::test]
async fn a_conversation_takes_a_bounded_number_of_requests(app: Application) -> laravel::Result<()> {
    let _disk = storage::fake("s3")?;
    let s = setup(&app).await;
    let id = start(&app, &s, "tenant-a", &s.contract).await.json()["id"]
        .as_str()
        .unwrap()
        .to_owned();
    for version in 0..20 {
        turn(&app, &s, "tenant-a", &id, clarification(version, &s.artifact))
            .await
            .assert_created();
    }
    turn(&app, &s, "tenant-a", &id, clarification(20, &s.artifact))
        .await
        .assert_status(409)
        .assert_json(json!({ "code": "turn_limit" }));
    Ok(())
}

/// A Studio session for another admin of `tenant` than [`session`]'s.
async fn session_as(app: &Application, broker: &str, tenant: &str, actor: &str) -> String {
    let response = app
        .post("/api/v1/studio/sessions")
        .token(broker)
        .json(json!({
            "tenantExternalId": tenant,
            "actorId": actor,
            "role": "admin",
            "audience": "studio",
            "nonce": format!("studio-saved-drafts-{actor}-nonce"),
        }))
        .await;
    response.assert_created();
    response.json()["token"].as_str().unwrap().to_owned()
}

#[laravel::test]
async fn saved_drafts_waiting_to_be_published_are_listed_for_the_tenant(app: Application) -> laravel::Result<()> {
    let _disk = storage::fake("s3")?;
    let s = setup(&app).await;
    let id = start(&app, &s, "tenant-a", &s.contract).await.json()["id"]
        .as_str()
        .unwrap()
        .to_owned();
    // A conversation without a saved draft is not waiting for anything.
    start(&app, &s, "tenant-a", &s.contract).await.assert_created();
    turn(&app, &s, "tenant-a", &id, drafted(0, &s.artifact, &plan(&s.contract)))
        .await
        .assert_created();

    let token = session(&app, &s.broker, "tenant-a").await;
    let listed = app.get("/api/v1/studio/conversations").token(&token).await;
    listed.assert_ok().assert_json(json!({
        "tenant": "tenant-a",
        "drafts": [{ "conversation": id, "feature": FEATURE, "name": null, "draftVersion": 1, "yours": true }],
    }));
    assert!(listed.json()["drafts"][0]["savedAt"].is_string());
    assert_eq!(listed.json()["drafts"].as_array().unwrap().len(), 1);

    // Another admin of the tenant (a publisher) sees it as someone else's.
    let token = session_as(&app, &s.broker, "tenant-a", "tenant-a-publisher").await;
    app.get("/api/v1/studio/conversations")
        .token(&token)
        .await
        .assert_ok()
        .assert_json(json!({ "drafts": [{ "conversation": id, "yours": false }] }));
    // Another tenant sees none of it.
    let token = session(&app, &s.broker, "tenant-b").await;
    let other = app.get("/api/v1/studio/conversations").token(&token).await;
    other.assert_ok().assert_json(json!({ "tenant": "tenant-b" }));
    assert_eq!(other.json()["drafts"], json!([]));

    // Once its base no longer runs, the draft is not waiting to be published any more.
    app.post(s.fx.installation_url("tenant-a", "/disable"))
        .token(&s.fx.publisher_token)
        .json(json!({ "reason": "incident" }))
        .await
        .assert_ok();
    let token = session(&app, &s.broker, "tenant-a").await;
    let closed = app.get("/api/v1/studio/conversations").token(&token).await;
    closed.assert_ok();
    assert_eq!(closed.json()["drafts"], json!([]));
    Ok(())
}
