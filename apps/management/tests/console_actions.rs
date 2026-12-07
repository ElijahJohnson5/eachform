//! `features.addNote`, the Console's one action (DF-7c, D5), called from host code exactly as a
//! page's button calls it: the input schema, the Console's `authorize`, the SDK's idempotency
//! claim in feature storage, `run` in one Console transaction, and one audit line per call.
#![allow(clippy::unwrap_used)]

mod support;

use app::eachform::context::trusted;
use app::eachform::{ConsoleSession, host};
use app::models::{AuditEvent, Feature, FeatureNote, HostApplication, Organization, Role, User};
use eachform_server::{ActionErrorCode, Invocation};
use laravel::model::create;
use laravel::testing::prelude::*;
use serde_json::Value;
use support::{console, user};

struct Org {
    organization: Organization,
    feature: Feature,
}

async fn org(slug: &str) -> Org {
    let organization = create!(Organization { name: slug, slug }).await.unwrap();
    let application = create!(HostApplication {
        organization_id: organization.id,
        name: "Field Service",
        slug: "fieldservice",
    })
    .await
    .unwrap();
    let feature = create!(Feature {
        application_id: application.id,
        slug: "billing",
    })
    .await
    .unwrap();
    Org { organization, feature }
}

async fn session(user: &User, organization: &Organization) -> ConsoleSession {
    let member = app::actions::access::Member::of(user, organization.id).await.unwrap();
    ConsoleSession {
        member,
        organization: organization.clone(),
    }
}

fn note(feature: &str, text: &str) -> Value {
    json!({ "app": "fieldservice", "feature": feature, "note": text })
}

/// Calls the action as `user` of `organization` with `key`.
async fn add(user: &User, organization: &Organization, input: &Value, key: &str) -> Result<Value, ActionErrorCode> {
    let host = host::resolve().await.unwrap();
    let session = session(user, organization).await;
    let context = trusted(&session.member);
    host.server
        .invoke(
            "features.addNote",
            input,
            Invocation {
                context: &context,
                host: &session,
                idempotency_key: key,
                trace_id: None,
            },
        )
        .await
        .map_err(|error| error.code)
}

async fn notes() -> Vec<FeatureNote> {
    FeatureNote::query().get().await.unwrap()
}

async fn audit(action: &str) -> Vec<AuditEvent> {
    AuditEvent::query()
        .filter(AuditEvent::action.eq(action))
        .get()
        .await
        .unwrap()
}

const KEY: &str = "0123456789abcdef0123456789abcdef";

#[laravel::test(app = console::with_features)]
async fn an_engineer_adds_a_note_once_per_key(app: Application) {
    console::start().await;
    let acme = org("acme").await;
    let engineer = user(&acme.organization, Role::Engineer).await;

    let added = add(
        &engineer,
        &acme.organization,
        &note("billing", "Ship after the audit."),
        KEY,
    )
    .await
    .unwrap();
    let made = notes().await;
    assert_eq!(made.len(), 1);
    assert_eq!(added, json!({ "id": made[0].id.to_string() }));
    assert_eq!(made[0].feature_id, acme.feature.id);
    assert_eq!(made[0].author_id, engineer.id);
    assert_eq!(made[0].body, "Ship after the audit.");

    // The same key again: the stored answer, no second note.
    let replayed = add(
        &engineer,
        &acme.organization,
        &note("billing", "Ship after the audit."),
        KEY,
    )
    .await
    .unwrap();
    assert_eq!(replayed, added);
    assert_eq!(notes().await.len(), 1);
    // The same key with other input is a conflict, not a second note.
    assert_eq!(
        add(&engineer, &acme.organization, &note("billing", "Something else."), KEY).await,
        Err(ActionErrorCode::IdempotencyConflict)
    );
    assert_eq!(notes().await.len(), 1);

    // Each call is a line in the organization's audit log, by the member, without the note.
    let succeeded = audit("console.feature_action.succeeded").await;
    assert_eq!(succeeded.len(), 1);
    assert_eq!(succeeded[0].organization_id, Some(acme.organization.id));
    assert_eq!(succeeded[0].actor_id, engineer.id.to_string());
    assert_eq!(succeeded[0].subject_id, "features.addNote");
    let event = &succeeded[0].current.as_ref().unwrap()["action"];
    assert_eq!(event["action"], "features.addNote");
    assert_eq!(event["idempotencyKey"], KEY);
    assert!(event["inputDigest"].as_str().unwrap().starts_with("sha256:"));
    assert!(
        !succeeded[0]
            .current
            .as_ref()
            .unwrap()
            .to_string()
            .contains("Ship after")
    );
    assert_eq!(audit("console.feature_action.replayed").await.len(), 1);

    // Every member, a viewer too, reads it on the feature's page.
    let viewer = user(&acme.organization, Role::Viewer).await;
    app.get("/orgs/acme/apps/fieldservice/features/billing")
        .acting_as(&viewer)
        .await
        .assert_inertia()
        .component("features/Show")
        .equals("notes.0.body", "Ship after the audit.")
        .equals("notes.0.author", engineer.name.as_str())
        .satisfies("notes", |notes: Vec<Value>| notes.len() == 1);
}

#[laravel::test(app = console::with_features)]
async fn viewers_and_other_organizations_features_are_refused(_app: Application) {
    console::start().await;
    let acme = org("acme").await;
    let globex = org("globex").await;
    let viewer = user(&acme.organization, Role::Viewer).await;
    let publisher = user(&acme.organization, Role::Publisher).await;
    let owner = user(&acme.organization, Role::Owner).await;

    // A viewer looks around without changing anything.
    assert_eq!(
        add(&viewer, &acme.organization, &note("billing", "Hello"), KEY).await,
        Err(ActionErrorCode::ActionDenied)
    );
    // No such feature, and another organization's application: refused alike.
    assert_eq!(
        add(
            &owner,
            &acme.organization,
            &note("nowhere", "Hello"),
            "1".repeat(32).as_str()
        )
        .await,
        Err(ActionErrorCode::ActionDenied)
    );
    // Globex has the same slugs: the session's organization decides which feature, never the
    // input.
    let added = add(
        &publisher,
        &acme.organization,
        &note("billing", "Hello"),
        "2".repeat(32).as_str(),
    )
    .await
    .unwrap();
    assert!(added["id"].is_string());
    let made = notes().await;
    assert_eq!(made.len(), 1);
    assert_eq!(made[0].organization_id, acme.organization.id);
    assert_ne!(made[0].feature_id, globex.feature.id);
    // An empty note fails the input schema before anyone is asked.
    assert_eq!(
        add(
            &owner,
            &acme.organization,
            &note("billing", ""),
            "3".repeat(32).as_str()
        )
        .await,
        Err(ActionErrorCode::InvalidActionInput)
    );

    assert_eq!(audit("console.feature_action.denied").await.len(), 2);
    assert_eq!(audit("console.feature_action.invalid_input").await.len(), 1);
    assert_eq!(notes().await.len(), 1);
}
