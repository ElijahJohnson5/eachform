//! Security review P3X-11: operators issue, rotate, list and revoke the platform build-worker
//! credential from the console, audited, in production too.

use app::models::{Credential, CredentialKind};
use laravel::testing::prelude::*;

async fn issue(app: &Application, args: &[&str]) -> String {
    let result = app.command_args(args.iter().copied()).await;
    result.assert_successful();
    let token = result.output().trim().to_owned();
    assert!(token.starts_with("efm_b_"), "stdout is the token alone: {token:?}");
    token
}

async fn lease_status(app: &Application, token: &str) -> u16 {
    app.post("/api/v1/build-worker/lease")
        .token(token)
        .json(json!({ "workerId": "worker-1" }))
        .await
        .status()
        .as_u16()
}

#[laravel::test]
async fn operators_issue_rotate_and_revoke_the_worker_credential(app: Application) -> laravel::Result<()> {
    let first = issue(
        &app,
        &[
            "build-worker:issue",
            "--operator",
            "ops@example.test",
            "--name",
            "pool-a",
        ],
    )
    .await;
    assert_eq!(lease_status(&app, &first).await, 204);
    let credential = Credential::first_where(Credential::kind.eq(CredentialKind::BuildWorker))
        .await?
        .ok_or_else(|| laravel::Error::msg("no credential"))?;
    // The expiry is computed just before the row is written, so the two instants are a moment
    // apart: compare them exactly (microseconds), not as whole seconds that can straddle a tick.
    let lifetime = credential
        .expires_at
        .map(|t| t.as_microsecond() - credential.created_at.as_microsecond());
    let thirty_days = 30 * 86_400 * 1_000_000_i64;
    assert!(
        lifetime.is_some_and(|lifetime| (lifetime - thirty_days).abs() < 1_000_000),
        "30 days by default, give or take the moment between computing and writing: {lifetime:?}"
    );
    app.assert_database_has(
        "audit_events",
        json!({ "action": "credential.issued", "actor_type": "operator", "actor_id": "ops@example.test" }),
    )
    .await;

    // Rotation: the new token works, the old one is revoked.
    let second = issue(
        &app,
        &[
            "build-worker:rotate",
            "--operator",
            "ops",
            "--name",
            "pool-a",
            "--days",
            "7",
        ],
    )
    .await;
    assert_eq!(lease_status(&app, &first).await, 401);
    assert_eq!(lease_status(&app, &second).await, 204);

    // The list never shows tokens.
    let listed = app.command("build-worker:list").await;
    listed
        .assert_successful()
        .assert_output_contains("revoked")
        .assert_output_contains("active");
    assert!(!listed.output().contains(&second) && !listed.output().contains(&first));

    // Revoke by prefix.
    app.command_args(["build-worker:revoke", &second[..12], "--operator", "ops"])
        .await
        .assert_successful();
    assert_eq!(lease_status(&app, &second).await, 401);
    app.assert_database_has(
        "audit_events",
        json!({ "action": "credential.revoked", "actor_type": "operator", "actor_id": "ops" }),
    )
    .await;
    Ok(())
}

#[laravel::test]
async fn worker_credentials_expire_and_need_an_operator(app: Application) -> laravel::Result<()> {
    app.command_args([
        "build-worker:issue",
        "--operator",
        "ops",
        "--name",
        "pool",
        "--days",
        "91",
    ])
    .await
    .assert_failed();
    app.command_args(["build-worker:issue", "--operator", "not valid", "--name", "pool"])
        .await
        .assert_failed();
    app.command_args(["build-worker:issue", "--name", "pool"])
        .await
        .assert_failed();

    let token = issue(
        &app,
        &[
            "build-worker:issue",
            "--operator",
            "ops",
            "--name",
            "pool",
            "--days",
            "1",
        ],
    )
    .await;
    assert_eq!(lease_status(&app, &token).await, 204);
    app.travel(2.days());
    assert_eq!(lease_status(&app, &token).await, 401);
    Ok(())
}
