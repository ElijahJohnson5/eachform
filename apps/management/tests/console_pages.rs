//! The Console's feature pages (DF-7b): `/orgs/{org}/custom/{*path}` resolved by the SDK for the
//! session's member, against the loopback fake runtime (`support/fake_pages.rs` scripts its
//! pages), with records in real Postgres under the storage role and every submit in the audit
//! log.
#![allow(clippy::unwrap_used)]

mod support;

use app::models::{AuditEvent, Organization, Role, User};
use laravel::model::create;
use laravel::testing::TestResponse;
use laravel::testing::prelude::*;
use serde_json::Value;
use support::{console, fake_pages, fake_runtime};

const PAGE: &str = "/orgs/acme/custom/release-notes?app=fieldservice";

/// The page's form, as `@eachform/react` posts it to the organization's page-submit route.
async fn add_note(app: &Application, user: &User, text: &str, key: &str) -> TestResponse {
    let body = json!({
        "surface": "custom.page",
        "slug": "release-notes",
        "pageContext": { "app": "fieldservice" },
        "feature": "console-release-notes",
        "pageId": "release-notes",
        "formId": "add",
        "values": { "text": text },
        "idempotencyKey": key,
    });
    app.post("/api/eachform/orgs/acme/page-submit")
        .header("x-eachform-request", "1")
        .header("origin", laravel::config().app.url.as_str())
        .header("accept", "application/json")
        .header("content-type", "application/json")
        .body(serde_json::to_vec(&body).unwrap())
        .acting_as(user)
        .await
}

fn texts(items: &Value) -> Vec<String> {
    items
        .as_array()
        .unwrap()
        .iter()
        .map(|item| item["body"]["text"].as_str().unwrap().to_owned())
        .collect()
}

#[laravel::test(app = console::with_features)]
async fn a_member_opens_a_page_and_reads_back_what_its_form_wrote(app: Application) {
    console::start().await;
    fake_pages::page(fake_pages::release_notes_for("fieldservice"));
    let fx = support::fixture().await;

    app.get(PAGE)
        .acting_as(&fx.viewer)
        .await
        .assert_inertia()
        .component("custom/Show")
        .equals("surface", "custom.page")
        .equals("page.title", "Release notes")
        .equals("path", json!(["release-notes"]))
        .equals("pageContext", json!({ "app": "fieldservice" }))
        .equals("page.panel.feature", "console-release-notes")
        .has_count("page.panel.data.notes.items", 0)
        .equals("eachform.pageSubmitEndpoint", "/api/eachform/orgs/acme/page-submit");

    // The runtime was asked for this organization's page, for this member, never the browser's.
    let asked = fake_runtime::received();
    let page = asked.iter().find(|request| request["slug"] == "release-notes").unwrap();
    assert_eq!(page["context"]["tenantId"], fx.organization.id.to_string());
    assert_eq!(page["context"]["actor"]["id"], fx.viewer.id.to_string());
    assert_eq!(page["context"]["actor"]["roles"], json!(["viewer"]));
    assert_eq!(page["pageContext"], json!({ "app": "fieldservice" }));

    // An engineer adds a note; a retry of the same attempt is replayed, not a second note.
    let key = "0".repeat(31) + "1";
    add_note(&app, &fx.engineer, "Tag v2.4 before Thursday", &key)
        .await
        .assert_ok();
    add_note(&app, &fx.engineer, "Tag v2.4 before Thursday", &key)
        .await
        .assert_ok();
    // A viewer may read the notes but not add one (the class's create roles).
    add_note(&app, &fx.viewer, "Not mine to add", &("0".repeat(31) + "2"))
        .await
        .assert_status(403);

    // The page reads back what was written, through the storage role.
    app.get(PAGE)
        .acting_as(&fx.viewer)
        .await
        .assert_inertia()
        .satisfies("page.panel.data.notes.items", |items: Value| {
            texts(&items) == ["Tag v2.4 before Thursday"]
        });
    let prefix = format!(
        "eachform/v1/{}/{}/{}/console-release-notes/notes/r/",
        laravel::config()
            .section::<app::config::console_features::ConsoleFeatures>()
            .app_id,
        laravel::config()
            .section::<app::config::console_features::ConsoleFeatures>()
            .environment,
        fx.organization.id
    );
    assert_eq!(support::storage::keys(&prefix).await.len(), 1);

    // Every submit is in the organization's audit log, attributed like the rest of it.
    let events = AuditEvent::query()
        .filter(AuditEvent::action.starts_with("console.feature_submit."))
        .get()
        .await
        .unwrap();
    let actions: Vec<&str> = events.iter().map(|event| event.action.as_str()).collect();
    assert!(actions.contains(&"console.feature_submit.written"), "{actions:?}");
    assert!(actions.contains(&"console.feature_submit.replayed"), "{actions:?}");
    assert!(actions.contains(&"console.feature_submit.refused"), "{actions:?}");
    let written = events
        .iter()
        .find(|event| event.action == "console.feature_submit.written")
        .unwrap();
    assert_eq!(written.organization_id, Some(fx.organization.id));
    assert_eq!(written.actor_type, "user");
    assert_eq!(written.actor_id, fx.engineer.id.to_string());
    assert_eq!(written.subject_type, "feature_record");
    assert!(written.subject_id.starts_with("console-release-notes/notes/"));
    assert_eq!(written.current.as_ref().unwrap()["submit"]["page"], "release-notes");
    assert_eq!(written.trace_id.len(), 32);
    let refused = events
        .iter()
        .find(|event| event.action == "console.feature_submit.refused")
        .unwrap();
    assert_eq!(refused.actor_id, fx.viewer.id.to_string());
}

#[laravel::test(app = console::with_features)]
async fn every_page_a_member_may_not_open_is_the_same_404(app: Application) {
    console::start().await;
    let mut owners_only = fake_pages::release_notes_for("fieldservice");
    owners_only["slug"] = json!("budget");
    owners_only["title"] = json!("Budget");
    owners_only["audience"] = json!({ "roles": ["owner"] });
    fake_pages::page(fake_pages::release_notes_for("fieldservice"));
    fake_pages::page(owners_only);
    let fx = support::fixture().await;
    let globex = create!(Organization {
        name: "Globex",
        slug: "globex"
    })
    .await
    .unwrap();
    let outsider = support::user(&globex, Role::Owner).await;

    let cases = [
        // No such page.
        ("/orgs/acme/custom/nothing-here", &fx.viewer),
        // A page whose audience leaves the viewer out.
        ("/orgs/acme/custom/budget", &fx.viewer),
        // A path that is not the page's own.
        ("/orgs/acme/custom/budget/release-notes", &fx.owner),
        // A route context the surface's schema refuses.
        ("/orgs/acme/custom/release-notes?app=Not%20a%20slug", &fx.owner),
        // Someone outside the organization, and a member asking for another organization.
        (PAGE, &outsider),
        ("/orgs/globex/custom/release-notes", &fx.owner),
    ];
    for (url, user) in cases {
        // The Console's ordinary 404 page, naming nothing about any page.
        let response = app.get(url).acting_as(user).await;
        response.assert_status(404);
        response
            .assert_inertia()
            .component("Error")
            .equals("error", json!({ "status": 404, "message": "Not Found" }))
            .missing("page");
        let text = response.text();
        assert!(!text.contains("Budget") && !text.contains("Release notes"), "{url}");
    }

    // The owner opens the page the audience names for them.
    app.get("/orgs/acme/custom/budget")
        .acting_as(&fx.owner)
        .await
        .assert_inertia()
        .equals("page.title", "Budget");
}

#[laravel::test(app = console::with_features)]
async fn records_of_another_organizations_application_are_refused(app: Application) {
    console::start().await;
    fake_pages::page(fake_pages::release_notes_for("billing"));
    let fx = support::fixture().await;
    let globex = create!(Organization {
        name: "Globex",
        slug: "globex"
    })
    .await
    .unwrap();
    create!(app::models::HostApplication {
        organization_id: globex.id,
        name: "Billing",
        slug: "billing",
    })
    .await
    .unwrap();

    // The page's records are anchored by an application acme does not have: the class refuses
    // them, so the page does not render.
    app.get("/orgs/acme/custom/release-notes?app=billing")
        .acting_as(&fx.owner)
        .await
        .assert_status(404);
}

#[laravel::test(app = console::with_features)]
async fn a_child_page_asked_for_by_its_slug_redirects_to_its_path(app: Application) {
    console::start().await;
    let mut child = fake_pages::release_notes_for("fieldservice");
    child["slug"] = json!("checklist");
    child["title"] = json!("Checklist");
    child["trail"] = json!([{ "slug": "release-notes", "title": "Release notes", "context": ["app"] }]);
    child["parents"] = json!({ "checklist": "release-notes" });
    fake_pages::page(child);
    let fx = support::fixture().await;

    app.get("/orgs/acme/custom/checklist?app=fieldservice")
        .acting_as(&fx.viewer)
        .await
        .assert_redirect_to("/orgs/acme/custom/release-notes/checklist?app=fieldservice");
    app.get("/orgs/acme/custom/release-notes/checklist?app=fieldservice")
        .acting_as(&fx.viewer)
        .await
        .assert_inertia()
        .equals("path", json!(["release-notes", "checklist"]))
        .equals("page.trail.0.title", "Release notes");
}

#[laravel::test(app = console::with_features)]
async fn a_runtime_that_cannot_answer_is_a_notice_with_a_diagnostic_id(app: Application) {
    console::start().await;
    fake_pages::down();
    let fx = support::fixture().await;

    app.get(PAGE)
        .acting_as(&fx.viewer)
        .await
        .assert_inertia()
        .component("custom/Show")
        .equals("page", Value::Null)
        .satisfies("diagnosticId", |id: String| id.len() == 32);
}

/// A storage database of this process's own, which no test made before.
fn fresh_storage() -> Application {
    let database = format!("eachform_feature_storage_fresh_{}", std::process::id());
    console::configure_with_storage(&support::storage::url_for(
        support::storage::ROLE,
        support::storage::PASSWORD,
        &database,
    ))
    .create()
}

/// The flake DF-7b saw: a page that reads records 404'd when it ran before any test that made
/// the storage database (dropped by a cleanup, or a fresh cluster). Starting a Console test
/// makes the storage the app reads through, so a page reads records from a database made just
/// now.
#[laravel::test(app = fresh_storage)]
async fn a_page_reads_records_from_storage_made_when_the_test_starts(app: Application) {
    let database = console::storage_database();
    support::storage::drop_database(&database).await;
    console::start().await;
    fake_pages::page(fake_pages::release_notes_for("fieldservice"));
    let fx = support::fixture().await;

    let page = app.get(PAGE).acting_as(&fx.viewer).await;
    support::storage::drop_database(&database).await;
    page.assert_inertia()
        .component("custom/Show")
        .has_count("page.panel.data.notes.items", 0);
}
