//! `console:setup` gives the Console's environment the Recommended publish policy (plan §3, D5):
//! a new page with its own records goes live on its own, a page using `features.addNote` and a
//! guard wait for review, and a policy a person saved is never changed.
#![allow(clippy::unwrap_used)]

mod support;

use std::collections::BTreeMap;

use app::actions::access::{Member, Trace};
use app::actions::publish_policies;
use app::models::{Environment, HostApplication, Organization, User};
use eachform_protocol::{
    Authority, ChangeFacts, Outcome, PolicyInputs, Revision, derive_change_facts, evaluate_policy,
    review_everything_policy,
};
use laravel::testing::prelude::*;
use serde_json::{Value, json};

const SETUP: &str = "console:setup --owner console-owner@example.test --json";
const FIXTURE: &str = concat!(env!("CARGO_MANIFEST_DIR"), "/eachform/features/console-release-notes");

fn with_storage() -> Application {
    app::testing::configure()
        .with_envs([("EACHFORM_STORAGE_DATABASE_URL", support::storage::url())])
        .create()
}

fn result(output: &str) -> Value {
    output.lines().find_map(|line| serde_json::from_str(line).ok()).unwrap()
}

fn read(path: &str) -> Value {
    serde_json::from_str(&std::fs::read_to_string(format!("{FIXTURE}/{path}")).unwrap()).unwrap()
}

async fn console_environment() -> Environment {
    let provider = Organization::first_where(Organization::slug.eq("eachform"))
        .await
        .unwrap()
        .unwrap();
    let console = HostApplication::first_where(
        HostApplication::organization_id.eq(provider.id) & HostApplication::slug.eq("console"),
    )
    .await
    .unwrap()
    .unwrap();
    Environment::first_where(Environment::application_id.eq(console.id))
        .await
        .unwrap()
        .unwrap()
}

/// The change facts of a first publish of the release-notes fixture (a page listing the
/// applications, a child page per application, a `notes` collection and a menu profile) against
/// the Console's committed contract and catalog.
fn release_notes_facts() -> ChangeFacts {
    let manifest = read("manifest.json");
    let pages: BTreeMap<String, Value> = manifest["pages"]
        .as_object()
        .unwrap()
        .iter()
        .map(|(id, page)| (id.clone(), read(page["ui"]["path"].as_str().unwrap())))
        .collect();
    let ui: BTreeMap<String, Value> = manifest["ui"]
        .as_object()
        .unwrap()
        .iter()
        .map(|(slot, tree)| (slot.clone(), read(tree["path"].as_str().unwrap())))
        .collect();
    let storage = read("storage.json");
    let contract: Value = serde_json::from_str(include_str!("../eachform/contracts/console.contract.json")).unwrap();
    let catalog: Value = serde_json::from_str(include_str!("../eachform/contracts/console.catalog.json")).unwrap();
    derive_change_facts(
        None,
        Revision {
            manifest: &manifest,
            pages: &pages,
            ui: &ui,
            storage: Some(&storage),
        },
        Authority {
            contract: &contract,
            catalog: &catalog,
        },
    )
    .unwrap()
}

/// `facts` with `extra` facts added, as the deriver would list them.
fn with(facts: &ChangeFacts, extra: Value) -> ChangeFacts {
    let mut document = serde_json::to_value(facts).unwrap();
    document["facts"].as_array_mut().unwrap().push(extra);
    serde_json::from_value(document).unwrap()
}

fn inputs(guarded: bool) -> PolicyInputs {
    PolicyInputs {
        tenant: "tenant-a".to_owned(),
        other_pages: 0,
        other_collections: 0,
        auto_publishes_last_hour: 0,
        guarded,
        slots: BTreeMap::new(),
    }
}

#[laravel::test(app = with_storage)]
async fn new_pages_go_live_and_notes_and_guards_wait_for_review(app: Application) -> laravel::Result<()> {
    support::storage::ensure_role().await;
    app.command(SETUP).await.assert_successful();
    let policy = publish_policies::current(&console_environment().await).await?.policy;

    let pages = release_notes_facts();
    let kinds: Vec<&str> = pages.facts.iter().map(|fact| fact.kind()).collect();
    assert!(
        kinds.contains(&"page.added") && kinds.contains(&"collection.added"),
        "{kinds:?}"
    );
    let decision = evaluate_policy(&policy, &pages, &inputs(false));
    assert_eq!(decision.outcome, Outcome::Permit, "{:?}", decision.reasons);

    // D5: features.addNote is not switched on for use without review.
    let notes = with(
        &pages,
        json!({
            "fact": "action.use",
            "name": "features.addNote",
            "description": "Adds an internal note to a feature, visible to the organization's members.",
            "pages": ["app-notes"],
        }),
    );
    assert_eq!(
        evaluate_policy(&policy, &notes, &inputs(false)).outcome,
        Outcome::Review
    );

    // Guards are on their floor: reviewed, whatever else the change is.
    let guard = with(
        &pages,
        json!({
            "fact": "guard.added",
            "hook": "publication.approve",
            "before": null,
            "after": format!("sha256:{}", "a".repeat(64)),
        }),
    );
    assert_eq!(evaluate_policy(&policy, &guard, &inputs(true)).outcome, Outcome::Review);
    Ok(())
}

#[laravel::test(app = with_storage)]
async fn a_policy_a_person_saved_is_left_alone(app: Application) -> laravel::Result<()> {
    support::storage::ensure_role().await;
    let first = result(app.command(SETUP).await.output());
    assert_eq!(first["policy"]["preset"], "recommended");
    assert_eq!(first["policy"]["set"], true);

    // The provider's owner goes back to reviewing everything.
    let environment = console_environment().await;
    let owner = User::first_where(User::email.eq("console-owner@example.test"))
        .await?
        .unwrap();
    let provider = Organization::first_where(Organization::slug.eq("eachform"))
        .await?
        .unwrap();
    let member = Member::of(&owner, provider.id).await?;
    let strict = serde_json::to_vec(&review_everything_policy()).unwrap();
    let (saved, changed) = publish_policies::put(&member, &Trace::new(), "console", "development", &strict).await?;
    assert!(changed);

    let again = app.command(SETUP).await;
    again.assert_successful();
    let again = result(again.output());
    assert_eq!(again["policy"]["preset"], "review-everything");
    assert_eq!(again["policy"]["revision"], saved.revision);
    assert_eq!(again["policy"]["set"], false);
    assert_eq!(again["policy"]["leftAlone"], true);
    let current = publish_policies::current(&environment).await?;
    assert_eq!(current.revision.map(|revision| revision.id), Some(saved.id));

    let text = app.command("console:setup --owner console-owner@example.test").await;
    text.assert_successful();
    assert!(
        text.output().contains("Publish policy: left at `review-everything`"),
        "{}",
        text.output()
    );
    Ok(())
}
