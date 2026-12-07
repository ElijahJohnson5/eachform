//! D7: the Console's own features are off by default, a half-configured "on" stops at startup,
//! and `off` (the break-glass) is logged and audited.
#![allow(clippy::unwrap_used)]

mod support;

use app::config::console_features::ConsoleFeatures;
use app::eachform::host;
use app::models::{AuditEvent, Organization, Role};
use laravel::model::create;
use laravel::testing::prelude::*;
use serde_json::Value;
use support::fake_runtime;

/// Every runtime setting present, pointed at the fake, but the switch unset. The feature
/// storage URL points at the fake too, so a storage connection would be counted as well.
fn unset_with_a_runtime() -> Application {
    let url = fake_runtime::bind();
    let storage = url.replace("http://", "postgres://eachform_storage:unused@") + "/features";
    app::testing::configure()
        .with_envs([
            ("EACHFORM_STORAGE_DATABASE_URL", storage),
            ("EACHFORM_CONSOLE_RUNTIME_URL", url),
            ("EACHFORM_CONSOLE_RUNTIME_KEY_ID", fake_runtime::KEY_ID.to_owned()),
            ("EACHFORM_CONSOLE_RUNTIME_SECRET", fake_runtime::secret_hex()),
        ])
        .create()
}

fn turned_off() -> Application {
    app::testing::configure()
        .with_envs([("EACHFORM_CONSOLE_FEATURES", "off".to_owned())])
        .create()
}

async fn slot_post(app: &Application, url: &str, organization: &Organization) -> laravel::testing::TestResponse {
    let user = support::user(organization, Role::Owner).await;
    app.post(url)
        .acting_as(&user)
        .header("x-eachform-request", "1")
        .header("accept", "application/json")
        .header("content-type", "application/json")
        .body(
            serde_json::to_vec(
                &json!({ "slot": "feature.details.sidebar", "slotContext": { "app": "fieldservice", "feature": "f" } }),
            )
            .unwrap(),
        )
        .await
}

#[laravel::test(app = unset_with_a_runtime)]
async fn unset_means_no_route_no_slot_and_nothing_sent(app: Application) {
    fake_runtime::serve();
    let fx = support::fixture().await;
    support::push_draft(&app, &fx, "1.0.0").await;

    // The Console works as before: its pages render, without a slot endpoint.
    app.get("/orgs/acme/apps/fieldservice/features/installation-compliance")
        .acting_as(&fx.viewer)
        .await
        .assert_inertia()
        .component("features/Show")
        .equals("eachform", Value::Null);
    app.get("/orgs/acme/apps/fieldservice")
        .acting_as(&fx.viewer)
        .await
        .assert_ok();

    // The route answers like any unknown path, for every method.
    let unknown = slot_post(&app, "/api/nowhere/at/all", &fx.organization).await;
    let slot = slot_post(&app, "/api/eachform/orgs/acme/slots", &fx.organization).await;
    slot.assert_status(404);
    unknown.assert_status(404);
    assert_eq!(slot.text(), unknown.text());
    app.get("/api/eachform/slots").await.assert_status(404);

    // No feature pages, no arranged menu, no overview layout: the Console as it was.
    app.get("/orgs/acme/custom/release-notes")
        .acting_as(&fx.viewer)
        .await
        .assert_status(404);
    app.get("/orgs/acme/apps/fieldservice")
        .acting_as(&fx.viewer)
        .await
        .assert_inertia()
        .equals("region", Value::Null)
        .equals("eachform", Value::Null);

    // No SDK was built: neither the runtime nor feature storage heard from the Console.
    assert!(laravel::resolve::<host::ConsoleHost>().await.is_err());
    assert_eq!(fake_runtime::connections(), 0);
}

#[laravel::test(app = turned_off)]
async fn off_is_the_break_glass_and_is_audited_once(app: Application) -> laravel::Result<()> {
    let acme = create!(Organization {
        name: "acme",
        slug: "acme"
    })
    .await?;
    slot_post(&app, "/api/eachform/orgs/acme/slots", &acme)
        .await
        .assert_status(404);

    let config = laravel::config().section::<ConsoleFeatures>().clone();
    host::record_switch(&config).await;
    host::record_switch(&config).await;
    let events = AuditEvent::query()
        .filter(AuditEvent::action.starts_with("console.features."))
        .get()
        .await?;
    assert_eq!(events.len(), 1, "audited when it changes, not at every start");
    assert_eq!(events[0].action, "console.features.off");
    assert_eq!(events[0].actor_type, "system");

    // Back on, then off again: each change is one event.
    let on = ConsoleFeatures {
        features: Some("on".to_owned()),
        ..config.clone()
    };
    host::record_switch(&on).await;
    host::record_switch(&config).await;
    let actions: Vec<String> = AuditEvent::query()
        .filter(AuditEvent::action.starts_with("console.features."))
        .get()
        .await?
        .into_iter()
        .map(|event| event.action)
        .collect();
    assert_eq!(actions.len(), 3);
    Ok(())
}

fn config(features: &str) -> ConsoleFeatures {
    ConsoleFeatures {
        features: Some(features.to_owned()),
        runtime_url: Some("http://127.0.0.1:9".to_owned()),
        runtime_key_id: Some("console".to_owned()),
        runtime_secret: Some(fake_runtime::secret_hex()),
        runtime_ca_file: None,
        app_id: "console".to_owned(),
        environment: "development".to_owned(),
        provider: "eachform".to_owned(),
        allowed_origins: None,
        storage_database_url: Some("postgres://eachform_storage:secret@127.0.0.1:9/control".to_owned()),
        environment_id: None,
        guard_fleet: None,
    }
}

#[laravel::test]
async fn on_but_half_configured_fails_naming_what_is_missing(_app: Application) {
    assert!(host::from_config(&config("on")).is_ok());

    let missing = ConsoleFeatures {
        runtime_url: None,
        runtime_secret: None,
        ..config("on")
    };
    let error = host::from_config(&missing).unwrap_err().to_string();
    assert!(error.contains("EACHFORM_CONSOLE_RUNTIME_URL"), "{error}");
    assert!(error.contains("EACHFORM_CONSOLE_RUNTIME_SECRET"), "{error}");
    assert!(!error.contains("EACHFORM_CONSOLE_RUNTIME_KEY_ID"), "{error}");

    // D7: no storage URL stops startup too, naming it; nothing connected to build the pool.
    let no_storage = ConsoleFeatures {
        storage_database_url: None,
        ..config("on")
    };
    let error = host::from_config(&no_storage).unwrap_err().to_string();
    assert!(error.contains("EACHFORM_STORAGE_DATABASE_URL"), "{error}");

    let short_secret = ConsoleFeatures {
        runtime_secret: Some("abcd".to_owned()),
        ..config("on")
    };
    let error = host::from_config(&short_secret).unwrap_err().to_string();
    assert!(error.contains("runtime.secret"), "{error}");
    assert!(!error.contains("abcd"), "the secret never appears: {error}");

    let remote_http = ConsoleFeatures {
        runtime_url: Some("http://runtime.example.com".to_owned()),
        ..config("on")
    };
    assert!(host::from_config(&remote_http).is_err());

    let typo = host::from_config(&config("yes")).unwrap_err().to_string();
    assert!(typo.contains("EACHFORM_CONSOLE_FEATURES"), "{typo}");
}
