//! The Console's guard hooks beyond the runtime's own answer (DF-7c): the verified installation
//! index lets an install through while the runtime is down only when it proves the organization
//! has no guard on the hook (ADR-0026), and a guard fleet member's allowed decision is kept as a
//! verified receipt with the write it allowed (ADR-0021), or blocks the write without one.
#![allow(clippy::unwrap_used)]

mod support;

use app::eachform::host;
use app::models::{
    ConsoleGuardReceipt, Environment, HostApplication, Installation, Membership, Organization, Role, User,
};
use laravel::model::create;
use laravel::str::Uuid;
use laravel::testing::prelude::*;
use serde_json::Value;
use std::sync::Mutex;
use support::fake_guards::{self, Guard};
use support::*;
use tempfile::TempDir;

/// The Console's own environment, by a fixed id the app is configured with.
const CONSOLE_ENVIRONMENT: &str = "0190f0f0-0000-7000-8000-00000000c0de";

/// The directory holding the trust root file, until the test that configured it takes it
/// (and deletes it when it ends, panics included).
static TRUST_DIR: Mutex<Option<TempDir>> = Mutex::new(None);

/// The test keys' trust root, as a file `EACHFORM_TRUST_ROOT_FILE` can name. The Console reads
/// it when the host is first resolved, inside the test, so the test holds its directory.
fn trust_root_file() -> String {
    let dir = tempfile::Builder::new()
        .prefix("eachform-console-trust-")
        .tempdir()
        .unwrap();
    let path = dir.path().join("trust-root.json");
    std::fs::write(&path, serde_json::to_vec(&app::testing::trust_root()).unwrap()).unwrap();
    *TRUST_DIR.lock().unwrap() = Some(dir);
    path.to_string_lossy().into_owned()
}

fn with_index() -> Application {
    console::configure()
        .with_envs([
            ("EACHFORM_CONSOLE_ENVIRONMENT_ID", CONSOLE_ENVIRONMENT.to_owned()),
            ("EACHFORM_TRUST_ROOT_FILE", trust_root_file()),
        ])
        .create()
}

fn with_fleet() -> Application {
    console::configure()
        .with_envs([("EACHFORM_CONSOLE_GUARD_FLEET", format!("local={}", fake_runtime::url()))])
        .create()
}

/// The provider of the Console's features, its `console` app and the environment the app is
/// configured with, set up by `console:setup`; returns the signed installation index the
/// control plane serves that environment's runtime.
async fn console_index(app: &Application) -> Value {
    storage::ensure_role().await;
    let provider = create!(Organization {
        name: "Eachform",
        slug: "eachform"
    })
    .await
    .unwrap();
    let owner = create!(User::factory() { email: "console-owner@example.test" })
        .await
        .unwrap();
    create!(Membership {
        organization_id: provider.id,
        user_id: owner.id,
        role: Role::Owner,
    })
    .await
    .unwrap();
    let console = create!(HostApplication {
        organization_id: provider.id,
        name: "Console",
        slug: "console",
    })
    .await
    .unwrap();
    create!(Environment {
        id: Uuid::parse_str(CONSOLE_ENVIRONMENT).unwrap(),
        application_id: console.id,
        name: "development",
        lease_seconds: 86_400_i64,
        is_test: true,
    })
    .await
    .unwrap();
    let setup = app
        .command("console:setup --owner console-owner@example.test --json")
        .await;
    setup.assert_successful();
    let result: Value = setup
        .output()
        .lines()
        .find_map(|line| serde_json::from_str(line).ok())
        .unwrap();
    let latest = app
        .get("/api/v1/runtime/snapshots/latest")
        .token(result["runtimeToken"].as_str().unwrap())
        .await;
    latest.assert_ok();
    latest.json()["index"].clone()
}

#[laravel::test(app = with_index)]
async fn a_proved_outage_lets_an_install_through(app: Application) -> laravel::Result<()> {
    let _trust_dir = TRUST_DIR.lock().unwrap().take();
    let _disk = laravel::storage::fake("s3")?;
    console::start().await;
    let fx = fixture().await;
    let (_, _, artifact) = approved_artifact(&app, &fx, "1.0.0").await;

    // Without an index the Console can trust, an outage blocks the install.
    fake_guards::script(Guard::Down);
    let host = host::resolve().await?;
    assert_eq!(
        host.server.refresh_installation_index().await.unwrap().outcome,
        "not_found"
    );
    install(&app, &fx, "tenant-a", &artifact).await.assert_status(503);

    // The control plane's signed index proves acme has no guard on installation.install: the
    // same outage lets it through, after asking.
    fake_guards::index(console_index(&app).await);
    assert_eq!(
        host.server.refresh_installation_index().await.unwrap().outcome,
        "stored"
    );
    let asked = fake_guards::evaluated().len();
    install(&app, &fx, "tenant-a", &artifact).await.assert_ok();
    assert_eq!(fake_guards::evaluated().len(), asked + 1);
    assert!(Installation::query().first().await?.is_some());

    // A denial is a decision, never an outage: the index does not override it.
    fake_guards::script(Guard::Deny("Not this week."));
    install(&app, &fx, "tenant-b", &artifact).await.assert_status(422);
    Ok(())
}

#[laravel::test(app = with_fleet)]
async fn a_fleet_members_receipt_is_kept_with_the_install(app: Application) -> laravel::Result<()> {
    let _disk = laravel::storage::fake("s3")?;
    console::start().await;
    let fx = fixture().await;
    let (_, _, artifact) = approved_artifact(&app, &fx, "1.0.0").await;

    fake_guards::script(Guard::Allow);
    install(&app, &fx, "tenant-a", &artifact).await.assert_ok();
    let receipts = ConsoleGuardReceipt::query().get().await?;
    assert_eq!(receipts.len(), 1);
    let receipt = &receipts[0];
    assert_eq!(receipt.hook, "installation.install");
    assert_eq!(receipt.member, "local");
    assert_eq!(receipt.subject, format!("tenant-a/{FEATURE}"));
    assert_eq!(receipt.organization_id, fx.organization.id);
    assert_eq!(receipt.user_id, fx.publisher.id);
    let host = host::resolve().await?;
    let claims = host.server.open_guard_attestation("local", &receipt.receipt).unwrap();
    assert_eq!(claims["hook"], "installation.install");

    // An allowed answer without a receipt, and a member that is down: blocked, nothing written.
    for guard in [Guard::AllowUnattested, Guard::Down] {
        fake_guards::script(guard);
        install(&app, &fx, "tenant-b", &artifact).await.assert_status(503);
    }
    assert_eq!(Installation::query().count().await?, 1);
    assert_eq!(ConsoleGuardReceipt::query().count().await?, 1);
    Ok(())
}
