//! The Console's main menu (`console.main`, shared with every organization page) and its
//! overview region (`overview.main`) as features arrange them (DF-7b), and their defaults on
//! any failure, against the loopback fake runtime (`support/fake_pages.rs`).
#![allow(clippy::unwrap_used)]

mod support;

use laravel::testing::prelude::*;
use serde_json::Value;
use support::{fake_pages, fake_runtime};

fn with_features() -> Application {
    let url = fake_runtime::bind();
    app::testing::configure()
        .with_envs([
            ("EACHFORM_CONSOLE_FEATURES", "on".to_owned()),
            ("EACHFORM_CONSOLE_RUNTIME_URL", url),
            ("EACHFORM_CONSOLE_RUNTIME_KEY_ID", fake_runtime::KEY_ID.to_owned()),
            ("EACHFORM_CONSOLE_RUNTIME_SECRET", fake_runtime::secret_hex()),
            ("EACHFORM_STORAGE_DATABASE_URL", support::storage::url()),
        ])
        .create()
}

const OVERVIEW: &str = "/orgs/acme/apps/fieldservice";

/// The menu as `(key, label)` per link, groups as `group:<label>` followed by their links.
fn arranged(menu: &Value) -> Vec<String> {
    let link = |link: &Value| format!("{}={}", link["key"].as_str().unwrap(), link["label"].as_str().unwrap());
    let mut out = Vec::new();
    for item in menu["items"].as_array().unwrap() {
        if item["kind"] == "group" {
            out.push(format!("group:{}", item["label"].as_str().unwrap()));
            out.extend(item["links"].as_array().unwrap().iter().map(link));
        } else {
            out.push(link(&item["link"]));
        }
    }
    out
}

const RESERVED: [&str; 3] = [
    "entry:settings=Settings",
    "entry:members=Members",
    "entry:credentials=Credentials",
];

fn with_reserved(customizable: &[&str]) -> Vec<String> {
    customizable
        .iter()
        .chain(RESERVED.iter())
        .map(|item| (*item).to_owned())
        .collect()
}

#[laravel::test(app = with_features)]
async fn a_menu_profile_arranges_the_menu_and_reserved_entries_stay(app: Application) {
    fake_runtime::serve();
    fake_pages::page(fake_pages::release_notes_for("fieldservice"));
    fake_pages::entries(vec![fake_pages::entry(
        "console-release-notes",
        "release-notes",
        "Release notes",
        10,
    )]);
    fake_pages::slot(
        "console.main",
        fake_pages::menu_profile(
            &json!([
                { "page": "release-notes", "label": "Notes" },
                { "group": "Records", "items": [{ "entry": "audit-log", "label": "History" }] }
            ]),
            &json!([{ "entry": "applications" }]),
        ),
    );
    let fx = support::fixture().await;

    let page = app.get("/orgs/acme").acting_as(&fx.viewer).await;
    let menu = page.assert_inertia().prop("eachform.menu").unwrap().clone();
    assert_eq!(menu["status"], "customized");
    assert_eq!(menu["feature"], "console-menu");
    assert_eq!(
        arranged(&menu),
        with_reserved(&["page:release-notes=Notes", "group:Records", "entry:audit-log=History",])
    );
    assert_eq!(menu["items"][1]["links"][0]["ownLabel"], "Audit log");
    assert_eq!(menu["items"][0]["link"]["href"], "/custom/release-notes");

    // Hidden is only off the rail: Applications still opens, and the page the profile renamed
    // still checks its own access.
    app.get("/orgs/acme").acting_as(&fx.viewer).await.assert_ok();
    app.get("/orgs/acme/custom/release-notes?app=fieldservice")
        .acting_as(&fx.viewer)
        .await
        .assert_ok();
}

#[laravel::test(app = with_features)]
async fn pages_a_member_may_not_open_are_not_in_their_menu(app: Application) {
    fake_runtime::serve();
    let mut budget = fake_pages::entry("console-budget", "budget", "Budget", 20);
    budget["audience"] = json!({ "roles": ["owner"] });
    fake_pages::entries(vec![
        fake_pages::entry("console-release-notes", "release-notes", "Release notes", 10),
        budget,
    ]);
    let fx = support::fixture().await;

    let viewer = app.get("/orgs/acme").acting_as(&fx.viewer).await;
    let menu = viewer.assert_inertia().prop("eachform.menu").unwrap().clone();
    assert_eq!(menu["status"], "default");
    assert_eq!(
        arranged(&menu),
        with_reserved(&[
            "entry:applications=Applications",
            "entry:audit-log=Audit log",
            "page:release-notes=Release notes",
        ])
    );
    let owner = app.get("/orgs/acme").acting_as(&fx.owner).await;
    let menu = owner.assert_inertia().prop("eachform.menu").unwrap().clone();
    assert!(arranged(&menu).contains(&"page:budget=Budget".to_owned()));
}

#[laravel::test(app = with_features)]
async fn the_menu_is_the_default_when_the_runtime_cannot_answer(app: Application) {
    fake_runtime::serve();
    fake_pages::down();
    let fx = support::fixture().await;

    let page = app.get("/orgs/acme").acting_as(&fx.viewer).await;
    let menu = page.assert_inertia().prop("eachform.menu").unwrap().clone();
    assert_eq!(menu["status"], "default");
    assert_eq!(menu["reason"], "unavailable");
    assert_eq!(
        arranged(&menu),
        with_reserved(&["entry:applications=Applications", "entry:audit-log=Audit log"])
    );
}

#[laravel::test(app = with_features)]
async fn a_profile_that_moves_a_reserved_entry_is_withheld_whole(app: Application) {
    fake_runtime::serve();
    fake_pages::slot(
        "console.main",
        fake_pages::menu_profile(
            &json!([{ "entry": "members", "label": "People" }, { "entry": "audit-log" }]),
            &json!([{ "entry": "applications" }]),
        ),
    );
    let fx = support::fixture().await;

    let page = app.get("/orgs/acme").acting_as(&fx.viewer).await;
    let menu = page.assert_inertia().prop("eachform.menu").unwrap().clone();
    assert_eq!(menu["status"], "default");
    assert_eq!(menu["reason"], "withheld");
    assert_eq!(
        arranged(&menu),
        with_reserved(&["entry:applications=Applications", "entry:audit-log=Audit log"])
    );
}

#[laravel::test(app = with_features)]
async fn a_layout_rearranges_the_overview_and_its_failure_is_the_default(app: Application) {
    fake_runtime::serve();
    let fx = support::fixture().await;

    // Nothing installed lays it out: the Console's own order.
    app.get(OVERVIEW)
        .acting_as(&fx.viewer)
        .await
        .assert_inertia()
        .component("applications/Show")
        .equals("region.status", "default")
        .equals("region.reason", "no_replacement")
        .equals("region.blocks", json!(["needsAttention", "recentActivity"]));

    fake_pages::slot("overview.main", fake_pages::overview_layout());
    let page = app.get(OVERVIEW).acting_as(&fx.viewer).await;
    page.assert_inertia()
        .equals("region.status", "replaced")
        .equals("region.feature", "console-overview")
        .equals("region.blocks", json!(["recentActivity", "needsAttention"]));
    // The region asked the runtime with the overview's application, for this organization.
    let asked = fake_runtime::received();
    let region = asked
        .iter()
        .rev()
        .find(|request| request["slot"] == "overview.main")
        .unwrap();
    assert_eq!(region["slotContext"], json!({ "app": "fieldservice" }));
    assert_eq!(region["context"]["tenantId"], fx.organization.id.to_string());
}

#[laravel::test(app = with_features)]
async fn the_overview_is_the_default_when_the_runtime_cannot_answer(app: Application) {
    fake_runtime::serve();
    fake_pages::slot("overview.main", fake_pages::overview_layout());
    fake_pages::down();
    let fx = support::fixture().await;

    app.get(OVERVIEW)
        .acting_as(&fx.viewer)
        .await
        .assert_inertia()
        .equals("region.status", "default")
        .equals("region.reason", "unavailable")
        .equals("region.blocks", json!(["needsAttention", "recentActivity"]));
}
