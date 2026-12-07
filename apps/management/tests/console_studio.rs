//! Studio inside the Console (DF-8b, D8): the SDK's Studio relay behind the Console's adapter,
//! against a loopback fake control plane (`support/fake_plane.rs`). Owners and engineers author;
//! owners, engineers and publishers publish (and read saved drafts, `console_studio_publishing.rs`);
//! viewers do neither; a non-member gets the uniform
//! 404. No engine runs: nothing here needs a model.
#![allow(clippy::unwrap_used)]

mod support;

use app::models::{Membership, Organization, Role, User};
use eachform_server::{Actor, TrustedContext, studio_instance_for};
use laravel::model::create;
use laravel::testing::TestResponse;
use laravel::testing::prelude::*;
use serde_json::Value;
use support::{fake_plane, fake_runtime};

const CONVERSATION: &str = "01980000-0000-7000-8000-0000000000c1";
const OFFER: &str = "01980000-0000-7000-8000-0000000000e1";

/// Every Studio setting, pointed at the fake control plane; the "engine" is the plane too,
/// which refuses its unsigned answers, so authoring reads as unavailable at once.
fn studio_envs(plane: String) -> [(&'static str, String); 5] {
    [
        ("EACHFORM_CONSOLE_STUDIO_ENGINE_URL", plane.clone()),
        ("EACHFORM_CONSOLE_STUDIO_ENGINE_KEY_ID", "console-studio".to_owned()),
        ("EACHFORM_CONSOLE_STUDIO_ENGINE_SECRET", "7e".repeat(32)),
        ("EACHFORM_CONSOLE_STUDIO_CONTROL_PLANE_URL", plane),
        (
            "EACHFORM_CONSOLE_STUDIO_BROKER_TOKEN",
            fake_plane::BROKER_TOKEN.to_owned(),
        ),
    ]
}

fn feature_envs() -> [(&'static str, String); 5] {
    [
        ("EACHFORM_CONSOLE_FEATURES", "on".to_owned()),
        ("EACHFORM_CONSOLE_RUNTIME_URL", fake_runtime::bind()),
        ("EACHFORM_CONSOLE_RUNTIME_KEY_ID", fake_runtime::KEY_ID.to_owned()),
        ("EACHFORM_CONSOLE_RUNTIME_SECRET", fake_runtime::secret_hex()),
        ("EACHFORM_STORAGE_DATABASE_URL", support::storage::url()),
    ]
}

fn with_studio() -> Application {
    let envs = feature_envs().into_iter().chain(studio_envs(fake_plane::bind()));
    app::testing::configure().with_envs(envs).create()
}

/// Features on, Studio not set up.
fn without_studio() -> Application {
    app::testing::configure().with_envs(feature_envs()).create()
}

/// Studio set up, features not on.
fn studio_without_features() -> Application {
    app::testing::configure()
        .with_envs(studio_envs("http://127.0.0.1:9".to_owned()))
        .create()
}

/// Half of Studio set up, features not on (so the app starts).
fn half_studio() -> Application {
    let [engine, key, secret, ..] = studio_envs("http://127.0.0.1:9".to_owned());
    app::testing::configure().with_envs([engine, key, secret]).create()
}

fn studio_url(organization: &str, rest: &str) -> String {
    format!("/api/eachform/orgs/{organization}/studio/{rest}")
}

/// A same-origin Studio request, as `@eachform/studio` sends it.
async fn studio(
    app: &Application,
    method: &str,
    url: &str,
    user: Option<&User>,
    body: Option<Vec<u8>>,
) -> TestResponse {
    let origin = laravel::config().app.url.clone();
    let request = match method {
        "GET" => app.get(url),
        _ => app.post(url),
    };
    let mut request = request
        .header("x-eachform-request", "1")
        .header("origin", origin.as_str())
        .header("accept", "application/json");
    if let Some(body) = body {
        request = request.header("content-type", "application/json").body(body);
    }
    if let Some(user) = user {
        request = request.acting_as(user);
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

fn instance(organization: &Organization, user: &User) -> String {
    studio_instance_for(&TrustedContext::new(
        organization.id.to_string(),
        Actor::new(user.id.to_string(), ["any"]),
    ))
}

#[laravel::test(app = with_studio)]
async fn owners_and_engineers_author_publishers_and_viewers_do_not(app: Application) {
    fake_plane::serve();
    let fx = support::fixture().await;
    let acme = fx.organization.slug.clone();

    for user in [&fx.owner, &fx.engineer] {
        let draft = studio(&app, "POST", &studio_url(&acme, "drafts"), Some(user), None).await;
        draft.assert_status(201);
        assert_eq!(draft.json()["slug"], "release-checklist");
        // An authoring call gets as far as the control plane (which has no such conversation).
        let path = format!("authoring/conversations/{CONVERSATION}");
        let shown = studio(&app, "GET", &studio_url(&acme, &path), Some(user), None).await;
        shown.assert_status(404);
    }
    let path = format!("authoring/conversations/{CONVERSATION}");
    let sessions = fake_plane::exchanges().len();
    // A publisher uses Studio but may not draft (the relay re-checks it); a viewer gets nothing.
    let draft = studio(&app, "POST", &studio_url(&acme, "drafts"), Some(&fx.publisher), None).await;
    draft.assert_status(403);
    assert_eq!(code_of(&draft), "studio_drafter_required");
    let draft = studio(&app, "POST", &studio_url(&acme, "drafts"), Some(&fx.viewer), None).await;
    draft.assert_status(403);
    assert_eq!(code_of(&draft), "studio_author_required");
    let shown = studio(&app, "GET", &studio_url(&acme, &path), Some(&fx.viewer), None).await;
    shown.assert_status(403);
    assert_eq!(code_of(&shown), "studio_author_required");
    assert_eq!(
        fake_plane::exchanges().len(),
        sessions,
        "a refused author opens no session"
    );
    // Reading a saved draft is not drafting (DF-8d): a publisher's read reaches the control plane.
    let shown = studio(&app, "GET", &studio_url(&acme, &path), Some(&fx.publisher), None).await;
    shown.assert_status(404);

    // The session says who from the session only: the organization's UUID, the user, admin.
    let exchange = &fake_plane::exchanges()[0];
    assert_eq!(exchange["tenantExternalId"], fx.organization.id.to_string());
    assert_eq!(exchange["actorId"], fx.owner.id.to_string());
    assert_eq!(exchange["role"], "admin");
    assert_eq!(exchange["audience"], "studio");
}

#[laravel::test(app = with_studio)]
async fn owners_engineers_and_publishers_may_publish_and_it_is_checked_every_time(app: Application) {
    fake_plane::serve();
    let fx = support::fixture().await;
    let acme = fx.organization.slug.clone();

    for (user, can_draft) in [(&fx.owner, true), (&fx.engineer, true), (&fx.publisher, false)] {
        let capabilities = studio(&app, "GET", &studio_url(&acme, "capabilities"), Some(user), None).await;
        capabilities.assert_ok();
        let body = capabilities.json();
        // D8: Studio hides the prompt from a publisher.
        assert_eq!(body["canDraft"], can_draft);
        assert_eq!(body["canPublish"], true);
        assert_eq!(body["tenantId"], fx.organization.id.to_string());
        assert_eq!(body["instance"], instance(&fx.organization, user));
        // The engine is not running: authoring is reported unavailable, not an error.
        assert_eq!(body["authoring"], Value::Null);
    }
    let viewer = studio(&app, "GET", &studio_url(&acme, "capabilities"), Some(&fx.viewer), None).await;
    viewer.assert_status(403);
    assert_eq!(code_of(&viewer), "studio_author_required");

    let publication = format!("offers/{OFFER}/publication");
    let body = || Some(serde_json::to_vec(&json!({ "bindingDigest": format!("sha256:{}", "b".repeat(64)) })).unwrap());
    let published = studio(
        &app,
        "POST",
        &studio_url(&acme, &publication),
        Some(&fx.publisher),
        body(),
    )
    .await;
    published.assert_status(201);
    assert_eq!(published.json()["id"], fake_plane::PUBLICATION_ID);

    // Demoted after the page loaded: the next publish is refused, before any session.
    Membership::query()
        .filter(Membership::user_id.eq(fx.publisher.id))
        .update()
        .role(Role::Viewer)
        .await
        .unwrap();
    let calls = fake_plane::calls().len();
    let refused = studio(
        &app,
        "POST",
        &studio_url(&acme, &publication),
        Some(&fx.publisher),
        body(),
    )
    .await;
    refused.assert_status(403);
    assert_eq!(fake_plane::calls().len(), calls);
}

#[laravel::test(app = with_studio)]
async fn non_members_get_the_uniform_404(app: Application) {
    fake_plane::serve();
    let fx = support::fixture().await;
    let globex = create!(Organization {
        name: "Globex",
        slug: "globex"
    })
    .await
    .unwrap();
    let outsider = support::user(&globex, Role::Owner).await;

    let other = studio(&app, "GET", &studio_url("acme", "capabilities"), Some(&outsider), None).await;
    let missing = studio(
        &app,
        "GET",
        &studio_url("nowhere", "capabilities"),
        Some(&fx.owner),
        None,
    )
    .await;
    let none = studio(&app, "GET", "/api/eachform/studio/capabilities", Some(&fx.owner), None).await;
    let slots = app
        .post("/api/eachform/orgs/acme/slots")
        .acting_as(&outsider)
        .header("x-eachform-request", "1")
        .header("content-type", "application/json")
        .body(serde_json::to_vec(&json!({ "slot": "feature.details.sidebar", "slotContext": {} })).unwrap())
        .await;
    slots.assert_status(404);
    for response in [&other, &missing, &none] {
        response.assert_status(404);
        assert_eq!(response.text(), slots.text());
    }
    // A guest is refused by the relay itself; neither opens a session.
    let guest = studio(&app, "GET", &studio_url("acme", "capabilities"), None, None).await;
    guest.assert_status(403);
    assert!(fake_plane::exchanges().is_empty());
}

#[laravel::test(app = with_studio)]
async fn studio_bodies_may_be_32_kib_and_nothing_else_may(app: Application) {
    fake_plane::serve();
    let fx = support::fixture().await;
    let ops = studio_url("acme", &format!("authoring/conversations/{CONVERSATION}/ops"));
    let edit = |size: usize| {
        let ops = json!([{ "op": "rename", "title": "x".repeat(size) }]);
        Some(serde_json::to_vec(&json!({ "ops": ops, "expectedVersion": 1, "turnId": CONVERSATION })).unwrap())
    };
    // 20 KiB reaches the relay (which reads it), 40 KiB does not.
    let within = studio(&app, "POST", &ops, Some(&fx.owner), edit(20_000)).await;
    assert_ne!(within.status(), 413, "{}", within.text());
    studio(&app, "POST", &ops, Some(&fx.owner), edit(40_000))
        .await
        .assert_status(413);
    // The other routes keep 16 KiB.
    let slots = json!({ "slot": "feature.details.sidebar", "slotContext": { "app": "x".repeat(20_000) } });
    let slots = serde_json::to_vec(&slots).unwrap();
    studio(
        &app,
        "POST",
        "/api/eachform/orgs/acme/slots",
        Some(&fx.owner),
        Some(slots),
    )
    .await
    .assert_status(413);
}

#[laravel::test(app = with_studio)]
async fn the_page_carries_studio_for_those_who_may_use_it(app: Application) {
    fake_plane::serve();
    fake_runtime::serve();
    let fx = support::fixture().await;

    for (user, can_author) in [(&fx.owner, true), (&fx.engineer, true), (&fx.publisher, false)] {
        let page = app.get("/orgs/acme").acting_as(user).await;
        let props = page.assert_inertia();
        let shared = props.prop("eachform.studio").unwrap().clone();
        assert_eq!(shared["endpoint"], "/api/eachform/orgs/acme/studio");
        assert_eq!(shared["instance"], instance(&fx.organization, user));
        assert_eq!(shared["canAuthor"], can_author);
        assert_eq!(shared["canPublish"], true);
        app.get("/orgs/acme/customize")
            .acting_as(user)
            .await
            .assert_inertia()
            .component("customize/Show");
    }
    let page = app.get("/orgs/acme").acting_as(&fx.viewer).await;
    assert_eq!(page.assert_inertia().prop("eachform.studio").unwrap(), &Value::Null);
    app.get("/orgs/acme/customize")
        .acting_as(&fx.viewer)
        .await
        .assert_status(404);

    // A draft's page at the Console's own page route: for those who draft or publish (a
    // publisher reviews what an engineer saved), a conversation id only.
    let draft = format!("/orgs/acme/custom/release-checklist?eachform-preview={CONVERSATION}");
    for user in [&fx.engineer, &fx.publisher] {
        app.get(&draft)
            .acting_as(user)
            .await
            .assert_inertia()
            .component("custom/Draft")
            .equals("conversation", CONVERSATION)
            .equals("slug", "release-checklist");
    }
    app.get(&draft).acting_as(&fx.viewer).await.assert_status(404);
    app.get("/orgs/acme/custom/release-checklist?eachform-preview=nope")
        .acting_as(&fx.owner)
        .await
        .assert_status(404);
}

#[laravel::test(app = without_studio)]
async fn features_without_studio_have_no_relay_launcher_or_page(app: Application) {
    fake_runtime::serve();
    let fx = support::fixture().await;
    let response = studio(&app, "GET", &studio_url("acme", "capabilities"), Some(&fx.owner), None).await;
    response.assert_status(404);
    assert_eq!(code_of(&response), "not_found");
    let page = app.get("/orgs/acme").acting_as(&fx.owner).await;
    assert_eq!(page.assert_inertia().prop("eachform.studio").unwrap(), &Value::Null);
    app.get("/orgs/acme/customize")
        .acting_as(&fx.owner)
        .await
        .assert_status(404);
}

#[laravel::test(app = studio_without_features)]
async fn studio_without_features_is_nothing(app: Application) {
    let fx = support::fixture().await;
    studio(&app, "GET", &studio_url("acme", "capabilities"), Some(&fx.owner), None)
        .await
        .assert_status(404);
    let page = app.get("/orgs/acme").acting_as(&fx.owner).await;
    assert_eq!(page.assert_inertia().prop("eachform").unwrap(), &Value::Null);
    app.get("/orgs/acme/customize")
        .acting_as(&fx.owner)
        .await
        .assert_status(404);
}

#[laravel::test(app = half_studio)]
async fn half_a_studio_stops_startup_naming_what_is_missing(_app: Application) {
    let features = app::config::console_features::ConsoleFeatures {
        features: Some("on".to_owned()),
        runtime_url: Some("http://127.0.0.1:9".to_owned()),
        runtime_key_id: Some("console".to_owned()),
        runtime_secret: Some(fake_runtime::secret_hex()),
        storage_database_url: Some("postgres://eachform_storage:secret@127.0.0.1:9/control".to_owned()),
        ..Default::default()
    };
    let error = app::eachform::host::from_config(&features).unwrap_err().to_string();
    assert!(error.contains("EACHFORM_CONSOLE_STUDIO_CONTROL_PLANE_URL"), "{error}");
    assert!(error.contains("EACHFORM_CONSOLE_STUDIO_BROKER_TOKEN"), "{error}");
    assert!(!error.contains("EACHFORM_CONSOLE_STUDIO_ENGINE_URL"), "{error}");
    assert!(!error.contains(&"7e".repeat(32)), "the secret never appears: {error}");
}
