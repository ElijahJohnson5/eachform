//! Studio inside the Console, DF-8d (D8): an engineer drafts, a publisher ships. A publisher opens
//! the draft an engineer saved, checks exactly the version they saw and publishes it, and can do
//! nothing that drafts; a viewer gets nothing. The SDK's relay runs behind the Console's adapter
//! against a loopback control plane (`support/fake_plane.rs`) and engine
//! (`support/fake_engine.rs`).
#![allow(clippy::unwrap_used)]

mod support;

use app::models::User;
use laravel::testing::TestResponse;
use laravel::testing::prelude::*;
use serde_json::Value;
use support::{fake_engine, fake_plane, fake_runtime};

const SAVED: &str = fake_plane::SAVED_CONVERSATION;
const OFFER: &str = "01980000-0000-7000-8000-0000000000e1";

fn with_studio_engine() -> Application {
    let plane = fake_plane::bind();
    let envs = [
        ("EACHFORM_CONSOLE_FEATURES", "on".to_owned()),
        ("EACHFORM_CONSOLE_RUNTIME_URL", fake_runtime::bind()),
        ("EACHFORM_CONSOLE_RUNTIME_KEY_ID", fake_runtime::KEY_ID.to_owned()),
        ("EACHFORM_CONSOLE_RUNTIME_SECRET", fake_runtime::secret_hex()),
        ("EACHFORM_STORAGE_DATABASE_URL", support::storage::url()),
        ("EACHFORM_CONSOLE_STUDIO_ENGINE_URL", fake_engine::bind()),
        ("EACHFORM_CONSOLE_STUDIO_ENGINE_KEY_ID", fake_engine::KEY_ID.to_owned()),
        ("EACHFORM_CONSOLE_STUDIO_ENGINE_SECRET", fake_engine::secret_hex()),
        ("EACHFORM_CONSOLE_STUDIO_CONTROL_PLANE_URL", plane),
        (
            "EACHFORM_CONSOLE_STUDIO_BROKER_TOKEN",
            fake_plane::BROKER_TOKEN.to_owned(),
        ),
    ];
    app::testing::configure().with_envs(envs).create()
}

/// A same-origin Studio request for `organization`, as `@eachform/studio` sends it.
async fn studio(
    app: &Application,
    organization: &str,
    method: &str,
    rest: &str,
    user: &User,
    body: Option<Value>,
) -> TestResponse {
    let url = format!("/api/eachform/orgs/{organization}/studio/{rest}");
    let origin = laravel::config().app.url.clone();
    let request = match method {
        "GET" => app.get(url),
        _ => app.post(url),
    };
    let mut request = request
        .header("x-eachform-request", "1")
        .header("origin", origin.as_str())
        .header("accept", "application/json")
        .acting_as(user);
    if let Some(body) = body {
        request = request
            .header("content-type", "application/json")
            .body(serde_json::to_vec(&body).unwrap());
    }
    request.await
}

fn code_of(response: &TestResponse) -> String {
    let body = response.json();
    body["code"]
        .as_str()
        .or(body["error"].as_str())
        .unwrap_or_default()
        .to_owned()
}

#[laravel::test(app = with_studio_engine)]
async fn a_publisher_publishes_the_draft_an_engineer_saved(app: Application) {
    fake_plane::serve();
    fake_engine::serve();
    let fx = support::fixture().await;
    let acme = fx.organization.slug.clone();
    fake_plane::saved_by(&fx.engineer.id.to_string());
    let candidates = format!("authoring/conversations/{SAVED}/candidates");

    // The publisher sees the engineer's draft waiting; the engineer sees it as theirs.
    let listed = studio(&app, &acme, "GET", "authoring/conversations", &fx.publisher, None).await;
    listed.assert_ok();
    let drafts = listed.json()["drafts"].clone();
    assert_eq!(drafts.as_array().unwrap().len(), 1);
    assert_eq!(drafts[0]["conversation"], SAVED);
    assert_eq!(drafts[0]["draftVersion"], fake_plane::SAVED_DRAFT);
    assert_eq!(drafts[0]["yours"], false);
    let theirs = studio(&app, &acme, "GET", "authoring/conversations", &fx.engineer, None).await;
    assert_eq!(theirs.json()["drafts"][0]["yours"], true);

    // Opened read only: the engine's view of the saved draft.
    let path = format!("authoring/conversations/{SAVED}");
    let shown = studio(&app, &acme, "GET", &path, &fx.publisher, None).await;
    shown.assert_ok();
    assert_eq!(shown.json()["draft"]["version"], fake_plane::SAVED_DRAFT);

    // A version the publisher did not see is never built.
    let stale = studio(
        &app,
        &acme,
        "POST",
        &candidates,
        &fx.publisher,
        Some(json!({ "draftVersion": 1 })),
    )
    .await;
    stale.assert_status(409);
    assert_eq!(code_of(&stale), "stale_draft");
    assert!(fake_engine::calls().iter().all(|(op, _)| op != "candidate"));
    assert!(fake_plane::builds().is_empty());

    // The version they saw is checked: the engine's build input goes to the control plane.
    let body = json!({ "draftVersion": fake_plane::SAVED_DRAFT });
    let checked = studio(&app, &acme, "POST", &candidates, &fx.publisher, Some(body)).await;
    checked.assert_status(201);
    assert!(fake_engine::calls().contains(&("candidate".to_owned(), json!(fake_plane::SAVED_DRAFT))));
    let builds = fake_plane::builds();
    assert_eq!(builds.len(), 1);
    assert_eq!(builds[0]["draftVersion"], fake_plane::SAVED_DRAFT);

    // And published into the publish policy.
    let publication = format!("offers/{OFFER}/publication");
    let binding = json!({ "bindingDigest": format!("sha256:{}", "b".repeat(64)) });
    let published = studio(&app, &acme, "POST", &publication, &fx.publisher, Some(binding)).await;
    published.assert_status(201);
    assert_eq!(published.json()["id"], fake_plane::PUBLICATION_ID);
}

#[laravel::test(app = with_studio_engine)]
async fn a_publisher_drafts_nothing_and_a_viewer_reads_nothing(app: Application) {
    fake_plane::serve();
    fake_engine::serve();
    let fx = support::fixture().await;
    let acme = fx.organization.slug.clone();
    let conversation = format!("authoring/conversations/{SAVED}");
    let turn_id = "01980000-0000-7000-8000-0000000000ab";
    let sessions = fake_plane::exchanges().len();

    let drafting = [
        (
            "authoring/conversations".to_owned(),
            json!({ "feature": "app-directory" }),
        ),
        (
            format!("{conversation}/turns"),
            json!({ "message": "Add a column", "expectedVersion": 4, "turnId": turn_id }),
        ),
        (
            format!("{conversation}/ops"),
            json!({ "turnId": turn_id, "expectedVersion": 4, "ops": { "kind": "rename" } }),
        ),
    ];
    for (path, body) in &drafting {
        let refused = studio(&app, &acme, "POST", path, &fx.publisher, Some(body.clone())).await;
        refused.assert_status(403);
        assert_eq!(code_of(&refused), "studio_drafter_required", "{path}");
    }
    let saved = studio(&app, &acme, "POST", "drafts", &fx.publisher, None).await;
    assert_eq!(code_of(&saved), "studio_drafter_required");

    let candidates = format!("{conversation}/candidates");
    for (method, path, body) in [
        ("GET", "authoring/conversations", None),
        ("GET", conversation.as_str(), None),
        ("POST", candidates.as_str(), Some(json!({ "draftVersion": 2 }))),
    ] {
        let refused = studio(&app, &acme, method, path, &fx.viewer, body).await;
        refused.assert_status(403);
        assert_eq!(code_of(&refused), "studio_author_required", "{path}");
    }
    assert_eq!(
        fake_plane::exchanges().len(),
        sessions,
        "a refused request opens no session"
    );
    assert!(fake_engine::calls().is_empty());
}
