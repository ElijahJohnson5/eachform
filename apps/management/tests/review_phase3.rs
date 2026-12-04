//! P3-X security review of Phase 3: the management control plane. See
//! `docs/phase3/security-review.md`.
//!
//! Each test asserts the property the review expected and names its finding (`P3X-n`); they
//! failed before H7 fixed the findings and are regression tests now.

mod support;

use app::actions::access::{Member, Trace};
use app::actions::credentials;
use app::actions::runtime_sync::{MAX_INSTANCES_PER_CREDENTIAL, STALE_INSTANCE_SECONDS};
use app::models::{BuildRunBlob, RuntimeInstance};
use laravel::inertia::AssertablePage;
use laravel::storage;
use laravel::testing::prelude::*;
use support::*;

fn text_prop(page: &AssertablePage, path: &str) -> laravel::Result<String> {
    page.prop(path)
        .and_then(serde_json::Value::as_str)
        .map(str::to_owned)
        .ok_or_else(|| laravel::Error::msg(format!("no text prop {path}")))
}

fn showing_invite_links() -> Application {
    app::testing::configure()
        .with_env("EACHFORM_SHOW_INVITE_LINKS", "true")
        .create()
}

/// P3X-1: outside `APP_ENV=production` (exactly), adding an unknown email created a
/// platform-wide user and showed its password to the inviting owner. Accounts are global and
/// `members::add` attached any existing account without consent, so when another organization
/// later added the same person, the first owner already held a working password for them and
/// acted in the other organization with the role it granted. Now owners only invite; a
/// membership exists only after the invitee accepts that organization's own invitation. Even
/// with the development flag that shows the inviting owner the link (the worst case: the owner
/// can create the account with a password of their choosing), another organization's invitation
/// gives that owner nothing.
#[laravel::test(app = showing_invite_links)]
async fn an_inviting_owner_cannot_sign_in_as_the_invitee_elsewhere(app: Application) -> laravel::Result<()> {
    let _mail = laravel::mail::fake();
    let acme = fixture_named("acme", "fieldservice").await;
    let globex = fixture_named("globex", "billing").await;

    // Acme's owner invites the victim and, holding the link, creates the account with a
    // password of their own.
    let page = app
        .post("/orgs/acme/members")
        .acting_as(&acme.owner)
        .form([("email", "victim@corp.test"), ("role", "viewer")])
        .await;
    page.assert_ok();
    let shown = page.assert_inertia();
    shown.missing("invited.password");
    let link = text_prop(&shown, "invited.link")?;
    let path = &link[link.find("/invitations/").unwrap_or(0)..];
    let password = "chosen by the acme owner";
    app.post(format!("{path}/account"))
        .form([
            ("name", "Victim"),
            ("password", password),
            ("password_confirmation", password),
        ])
        .await
        .assert_redirect();

    // Later Globex invites the same person as a publisher: no membership until the invitee
    // accepts Globex's own invitation (sent to them, not to Acme's owner).
    let page = app
        .post("/orgs/globex/members")
        .acting_as(&globex.owner)
        .form([("email", "victim@corp.test"), ("role", "publisher")])
        .await;
    page.assert_ok();

    // Acme's owner signs in as the account they created, and cannot reach Globex.
    let login = app
        .post("/login")
        .form([("email", "victim@corp.test"), ("password", password)])
        .await;
    let globex_page = app.get("/orgs/globex/members").with_cookies_from(&login).await;
    assert!(
        login.status().as_u16() != 302 || globex_page.status().as_u16() != 200,
        "the inviting owner of another organization signed in as the invitee and reached globex \
         (login {}, /orgs/globex/members {})",
        login.status(),
        globex_page.status()
    );
    Ok(())
}

/// P3X-3: `POST /login` had no rate limit (only `RedirectIfAuthenticated`; the web group
/// installs no `Throttle`). Online password guessing against any account, owners included, was
/// bounded only by request throughput. Failed sign-ins are now limited per email and address,
/// per email and per address (`tests/auth.rs`).
#[laravel::test]
async fn repeated_failed_logins_are_throttled(app: Application) -> laravel::Result<()> {
    let fx = fixture().await;
    let mut statuses = Vec::new();
    for attempt in 0..30 {
        let response = app
            .post("/login")
            .from("/login")
            .form([
                ("email", fx.owner.email.as_str()),
                ("password", format!("guess-{attempt}").as_str()),
            ])
            .await;
        statuses.push(response.status().as_u16());
    }
    assert!(
        statuses.contains(&429),
        "30 wrong passwords in a row were never throttled: {statuses:?}"
    );
    Ok(())
}

/// P3X-6: `build_worker::upload` checked the per-build count and byte quotas before the
/// write, without a lock, and the locked transaction afterwards re-checked only the lease.
/// Parallel uploads under one lease all passed the check: three 30 MiB blobs (90 MiB) were stored
/// against a 64 MiB per-build quota. The quota is now reserved by a conditional `UPDATE` before
/// the write. Needs the platform build-worker credential and a live lease.
#[laravel::test]
async fn concurrent_uploads_cannot_exceed_the_build_quota(app: Application) -> laravel::Result<()> {
    let _disk = storage::fake("s3")?;
    let fx = fixture().await;
    activate_contract(&app, &fx).await;
    let (revision, _) = push_draft(&app, &fx, "1.1.0").await;
    let run = queue_build(&app, &fx, revision).await;
    let leased = lease(&app, &fx).await;
    let token = leased["leaseToken"].as_str().unwrap_or_default().to_owned();

    let blob = |fill: u8| vec![fill; 30 * 1024 * 1024];
    let (one, two, three) = (blob(1), blob(2), blob(3));
    let (a, b, c) = tokio::join!(
        upload(&app, &fx, run, &token, &one),
        upload(&app, &fx, run, &token, &two),
        upload(&app, &fx, run, &token, &three),
    );
    let statuses = [a.status().as_u16(), b.status().as_u16(), c.status().as_u16()];
    let stored: i64 = BuildRunBlob::query()
        .filter(BuildRunBlob::build_run_id.eq(run))
        .get()
        .await?
        .iter()
        .map(|blob| blob.size)
        .sum();
    assert!(
        stored <= 64 * 1024 * 1024,
        "{stored} bytes recorded against a 64 MiB quota (statuses {statuses:?})"
    );
    Ok(())
}

/// P3X-7: every ack with a new `instanceId` created a `runtime_instances` row (and an audit
/// event), with no cap, and an ack that reused another instance's id overwrote its reported
/// state. A runtime credential (held at the customer site, often shared by several runtimes)
/// could bury the real instances (the environment page shows the newest 100) or make a broken
/// runtime look active. Now one credential registers at most `MAX_INSTANCES_PER_CREDENTIAL`
/// live instances, and an instance row belongs to the credential that created it.
#[laravel::test]
async fn a_runtime_credential_cannot_create_unbounded_instances(app: Application) -> laravel::Result<()> {
    let _disk = storage::fake("s3")?;
    let fx = fixture().await;
    activate_contract(&app, &fx).await;
    let mut statuses = Vec::new();
    for n in 0..150 {
        let response = app
            .post("/api/v1/runtime/ack")
            .token(&fx.runtime_token)
            .json(ack_body(&format!("rt-flood-{n}")))
            .await;
        statuses.push(response.status().as_u16());
    }
    let instances = RuntimeInstance::query().count().await?;
    assert!(
        instances <= 100,
        "{instances} runtime instances registered by one credential"
    );
    assert_eq!(instances, MAX_INSTANCES_PER_CREDENTIAL as u64);
    assert!(statuses[..MAX_INSTANCES_PER_CREDENTIAL].iter().all(|s| *s == 204));
    assert!(statuses[MAX_INSTANCES_PER_CREDENTIAL..].iter().all(|s| *s == 409));
    Ok(())
}

/// P3X-7: a stale instance (not seen for `STALE_INSTANCE_SECONDS`) makes room for a new one;
/// a live one never does.
#[laravel::test]
async fn stale_instances_make_room_for_new_ones(app: Application) -> laravel::Result<()> {
    let _disk = storage::fake("s3")?;
    let fx = fixture().await;
    activate_contract(&app, &fx).await;
    let ack = |id: String| {
        app.post("/api/v1/runtime/ack")
            .token(&fx.runtime_token)
            .json(ack_body(&id))
    };
    for n in 0..MAX_INSTANCES_PER_CREDENTIAL {
        ack(format!("rt-{n}")).await.assert_no_content();
    }
    ack("rt-new".to_owned()).await.assert_status(409);

    // Everyone but rt-0 keeps acking; rt-0 goes quiet.
    app.travel((STALE_INSTANCE_SECONDS + 60).seconds());
    for n in 1..MAX_INSTANCES_PER_CREDENTIAL {
        ack(format!("rt-{n}")).await.assert_no_content();
    }
    ack("rt-new".to_owned()).await.assert_no_content();
    let ids: Vec<String> = RuntimeInstance::query().pluck(RuntimeInstance::instance_id).await?;
    assert_eq!(ids.len(), MAX_INSTANCES_PER_CREDENTIAL);
    assert!(!ids.contains(&"rt-0".to_owned()) && ids.contains(&"rt-new".to_owned()));
    app.assert_database_has("audit_events", json!({ "action": "runtime.pruned" }))
        .await;

    // The next new instance finds no stale one.
    ack("rt-newer".to_owned()).await.assert_status(409);
    Ok(())
}

/// P3X-7: another runtime credential of the environment cannot overwrite an instance's report
/// while the credential that registered it is usable; after that one is revoked (a rotation),
/// the instance moves to the new credential.
#[laravel::test]
async fn an_instance_belongs_to_the_credential_that_registered_it(app: Application) -> laravel::Result<()> {
    let _disk = storage::fake("s3")?;
    let fx = fixture().await;
    activate_contract(&app, &fx).await;
    let member = Member::of(&fx.owner, fx.organization.id).await?;
    let other = credentials::issue_runtime(&member, &Trace::new(), &fx.environment, "other").await?;

    app.post("/api/v1/runtime/ack")
        .token(&fx.runtime_token)
        .json(ack_body("rt-a"))
        .await
        .assert_no_content();
    app.post("/api/v1/runtime/ack")
        .token(&other.token)
        .json(json!({
            "protocol": 1,
            "instanceId": "rt-a",
            "runtimeVersion": "6.6.6",
            "state": "error",
            "observedAt": "2026-12-03T10:00:00Z"
        }))
        .await
        .assert_status(409);
    let instance = RuntimeInstance::first_where(RuntimeInstance::instance_id.eq("rt-a"))
        .await?
        .ok_or_else(|| laravel::Error::msg("rt-a is gone"))?;
    assert_eq!(instance.runtime_version, "0.1.0");

    let first = instance.credential_id.ok_or_else(|| laravel::Error::msg("unbound"))?;
    credentials::revoke(&member, &Trace::new(), first).await?;
    app.post("/api/v1/runtime/ack")
        .token(&other.token)
        .json(ack_body("rt-a"))
        .await
        .assert_no_content();
    let instance = RuntimeInstance::first_where(RuntimeInstance::instance_id.eq("rt-a"))
        .await?
        .ok_or_else(|| laravel::Error::msg("rt-a is gone"))?;
    assert_eq!(instance.credential_id, Some(other.credential.id));
    Ok(())
}

fn ack_body(instance_id: &str) -> serde_json::Value {
    json!({
        "protocol": 1,
        "instanceId": instance_id,
        "runtimeVersion": "0.1.0",
        "state": "unknown",
        "observedAt": "2026-12-03T10:00:00Z"
    })
}
