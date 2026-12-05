//! Studio turns by browser-made ids (E3-b, ADR-0029): leases that run out, idempotent saves,
//! stopping, one model turn at a time, no build while one runs, direct edits and undo, all in
//! the tenant's scope (another tenant's turn is a uniform not-found).

#![allow(clippy::unwrap_used)]

mod support;

use app::models::{StudioAuthoringTurn, StudioConversationTurn};
use laravel::db;
use laravel::storage;
use laravel::testing::TestResponse;
use laravel::testing::prelude::*;
use serde_json::Value;
use support::candidates::*;
use support::studio::{declared, session};
use support::*;

const TURN: &str = "0b9a4f8e-7c1d-4e2f-9a3b-5c6d7e8f9a01";
const OTHER: &str = "0b9a4f8e-7c1d-4e2f-9a3b-5c6d7e8f9a02";
const EDIT: &str = "0b9a4f8e-7c1d-4e2f-9a3b-5c6d7e8f9a03";
const UNDO: &str = "0b9a4f8e-7c1d-4e2f-9a3b-5c6d7e8f9a04";

fn batch() -> Value {
    json!({ "opsVersion": 1, "ops": [{ "op": "setPageTitle", "page": "p", "title": "T" }] })
}

/// A draft turn saved with `turn_id` (a model turn, or with `edit` a direct edit).
fn turn_body(s: &Setup, expected: i64, turn_id: &str, edit: Option<Option<&str>>) -> Value {
    let plan = plan(&s.contract, &format!("1.{}.0", expected + 1));
    let mut body = json!({
        "expectedVersion": expected,
        "baseArtifactDigest": s.base,
        "state": "previewing",
        "message": { "text": "A change" },
        "reply": { "kind": "draft", "body": { "summary": "Draft." } },
        "draft": {
            "plan": plan,
            "planDigest": digest(&canonical(&plan)),
            "manifestDigest": "sha256:3333333333333333333333333333333333333333333333333333333333333333",
            "briefDigest": BRIEF,
        },
        "turnId": turn_id,
        "turn": {
            "kind": "model",
            "batches": [batch()],
            "inverse": [batch()],
            "changes": ["Renamed the page “P” to “T”"],
            "undoes": null,
        },
    });
    if let Some(undoes) = edit {
        body["message"] = Value::Null;
        body["reply"] = json!({ "kind": "edit", "body": { "text": "You renamed the page" } });
        body["turn"]["kind"] = json!("edit");
        body["turn"]["undoes"] = json!(undoes);
    }
    body
}

async fn save(app: &Application, s: &Setup, tenant: &str, body: Value) -> TestResponse {
    let token = session(app, &s.broker, tenant).await;
    app.post(format!("/api/v1/studio/conversations/{}/turns", s.conversation))
        .token(&token)
        .json(body)
        .await
}

async fn lease(app: &Application, s: &Setup, tenant: &str, turn: &str, kind: &str) -> TestResponse {
    let token = session(app, &s.broker, tenant).await;
    app.post(format!(
        "/api/v1/studio/conversations/{}/turns/{turn}/lease",
        s.conversation
    ))
    .token(&token)
    .json(json!({ "kind": kind }))
    .await
}

async fn status(app: &Application, s: &Setup, tenant: &str, turn: &str) -> TestResponse {
    let token = session(app, &s.broker, tenant).await;
    app.get(format!("/api/v1/studio/conversations/{}/turns/{turn}", s.conversation))
        .token(&token)
        .await
}

async fn stop(app: &Application, s: &Setup, turn: &str) -> TestResponse {
    let token = session(app, &s.broker, "tenant-a").await;
    app.post(format!(
        "/api/v1/studio/conversations/{}/turns/{turn}/cancellation",
        s.conversation
    ))
    .token(&token)
    .json(json!({}))
    .await
}

#[laravel::test]
async fn a_leased_turn_saves_once_and_is_read_back_only_by_its_tenant(app: Application) -> laravel::Result<()> {
    let _disk = storage::fake("s3")?;
    let s = setup(&app).await;
    lease(&app, &s, "tenant-a", TURN, "model")
        .await
        .assert_ok()
        .assert_json(json!({ "turnId": TURN, "kind": "model", "status": "running" }));
    // Renewing keeps it running; another tenant cannot see or renew it.
    lease(&app, &s, "tenant-a", TURN, "model").await.assert_ok();
    status(&app, &s, "tenant-b", TURN).await.assert_not_found();
    lease(&app, &s, "tenant-b", TURN, "model").await.assert_not_found();
    status(&app, &s, "tenant-a", OTHER).await.assert_not_found();
    // One model turn at a time per conversation.
    lease(&app, &s, "tenant-a", OTHER, "model")
        .await
        .assert_status(409)
        .assert_json(json!({ "code": "turn_running" }));

    save(&app, &s, "tenant-a", turn_body(&s, 0, TURN, None))
        .await
        .assert_created()
        .assert_json(json!({ "version": 1, "authorTurns": 1, "history": [{ "turnId": TURN, "kind": "model", "version": 1, "undoable": true }] }));
    // The same save again (a retry after a dropped answer): stored once, answered as saved.
    let again = save(&app, &s, "tenant-a", turn_body(&s, 0, TURN, None)).await;
    again.assert_created().assert_json(json!({ "version": 1 }));
    assert_eq!(StudioConversationTurn::query().count().await?, 2);
    assert_eq!(again.json()["turns"][0]["turnId"], json!(TURN));
    status(&app, &s, "tenant-a", TURN)
        .await
        .assert_ok()
        .assert_json(json!({ "status": "saved", "version": 1, "inverse": [batch()] }));
    stop(&app, &s, TURN)
        .await
        .assert_status(409)
        .assert_json(json!({ "code": "turn_saved" }));
    status(&app, &s, "tenant-b", TURN).await.assert_not_found();
    Ok(())
}

#[laravel::test]
async fn an_expired_or_stopped_turn_is_never_saved(app: Application) -> laravel::Result<()> {
    let _disk = storage::fake("s3")?;
    let s = setup(&app).await;
    lease(&app, &s, "tenant-a", TURN, "model").await.assert_ok();
    // The host died mid-turn: its lease runs out.
    db::query!("UPDATE studio_authoring_turns SET lease_expires_at = now() - interval '1 second'")
        .statement()
        .await?;
    status(&app, &s, "tenant-a", TURN)
        .await
        .assert_ok()
        .assert_json(json!({ "status": "failed", "failure": "expired" }));
    save(&app, &s, "tenant-a", turn_body(&s, 0, TURN, None))
        .await
        .assert_status(409)
        .assert_json(json!({ "code": "turn_ended" }));
    lease(&app, &s, "tenant-a", TURN, "model")
        .await
        .assert_status(409)
        .assert_json(json!({ "code": "turn_ended" }));

    // A new turn may run once the old one expired; Stop ends it.
    lease(&app, &s, "tenant-a", OTHER, "model").await.assert_ok();
    stop(&app, &s, OTHER)
        .await
        .assert_ok()
        .assert_json(json!({ "status": "failed", "failure": "stopped" }));
    save(&app, &s, "tenant-a", turn_body(&s, 0, OTHER, None))
        .await
        .assert_status(409)
        .assert_json(json!({ "code": "turn_ended" }));
    assert_eq!(StudioConversationTurn::query().count().await?, 0);
    Ok(())
}

#[laravel::test]
async fn no_draft_is_built_while_studio_works_on_a_turn(app: Application) -> laravel::Result<()> {
    let _disk = storage::fake("s3")?;
    let s = setup(&app).await;
    let (built, source) = declared("1.1.0");
    let plan_digest = draft(&app, &s, 0, "1.1.0", &built).await;
    lease(&app, &s, "tenant-a", TURN, "model").await.assert_ok();
    request_build(&app, &s, "tenant-a", build_body(&s, 1, &plan_digest, &built, &source))
        .await
        .assert_status(409)
        .assert_json(json!({ "code": "turn_running" }));
    stop(&app, &s, TURN).await.assert_ok();
    request_build(&app, &s, "tenant-a", build_body(&s, 1, &plan_digest, &built, &source))
        .await
        .assert_created();
    Ok(())
}

#[laravel::test]
async fn edits_and_undos_are_saved_turns_that_are_not_requests(app: Application) -> laravel::Result<()> {
    let _disk = storage::fake("s3")?;
    let s = setup(&app).await;
    save(&app, &s, "tenant-a", turn_body(&s, 0, TURN, None))
        .await
        .assert_created();
    let edited = save(&app, &s, "tenant-a", turn_body(&s, 1, EDIT, Some(None))).await;
    edited
        .assert_created()
        .assert_json(json!({ "version": 2, "authorTurns": 1, "draft": { "version": 2 } }));
    let turns = edited.json()["turns"].as_array().unwrap().clone();
    assert_eq!(turns.last().unwrap()["kind"], json!("edit"));
    assert_eq!(turns.last().unwrap()["author"], json!("admin"));

    // An undo names a saved, undoable turn of this conversation.
    save(&app, &s, "tenant-a", turn_body(&s, 2, UNDO, Some(Some(OTHER))))
        .await
        .assert_status(409)
        .assert_json(json!({ "code": "invalid_draft" }));
    save(&app, &s, "tenant-a", turn_body(&s, 2, UNDO, Some(Some(EDIT))))
        .await
        .assert_created()
        .assert_json(json!({ "version": 3, "history": [{ "turnId": TURN }, { "turnId": EDIT }, { "turnId": UNDO, "undoes": EDIT }] }));

    // An edit is not a request: it carries no message; a request carries one.
    let mut no_message = turn_body(&s, 3, OTHER, None);
    no_message["message"] = Value::Null;
    save(&app, &s, "tenant-a", no_message)
        .await
        .assert_status(409)
        .assert_json(json!({ "code": "invalid_draft" }));
    let mut not_batches = turn_body(&s, 3, OTHER, Some(None));
    not_batches["turn"]["batches"] = json!([{ "ops": "drop" }]);
    save(&app, &s, "tenant-a", not_batches)
        .await
        .assert_status(409)
        .assert_json(json!({ "code": "invalid_draft" }));
    assert_eq!(StudioAuthoringTurn::query().count().await?, 3);
    Ok(())
}
