//! Bearer credentials on `/api/v1`: hashed at rest, kind- and scope-bound, expiring, revocable,
//! and never wider than the user's role.

mod support;

use app::actions::access::{Member, Trace};
use app::actions::credentials;
use app::models::{Credential, CredentialKind};
use laravel::model::update;
use laravel::storage;
use laravel::testing::prelude::*;
use support::*;

#[laravel::test]
async fn requests_without_a_valid_token_are_unauthenticated(app: Application) -> laravel::Result<()> {
    let fx = fixture().await;
    let url = fx.feature_url("/drafts");

    app.post(&url).json(source_bundle("1.0.0")).await.assert_unauthorized();
    app.post(&url)
        .token("efm_u_not-a-real-token")
        .json(source_bundle("1.0.0"))
        .await
        .assert_unauthorized();
    app.get("/api/v1/runtime/snapshots/latest").await.assert_unauthorized();
    app.post("/api/v1/build-worker/lease")
        .json(json!({ "workerId": "w" }))
        .await
        .assert_unauthorized();

    Ok(())
}

#[laravel::test]
async fn only_the_sha256_of_a_token_is_stored(_app: Application) -> laravel::Result<()> {
    let fx = fixture().await;
    let member = Member::of(&fx.engineer, fx.organization.id).await?;
    let issued =
        credentials::issue_user_token(&member, &Trace::new(), "laptop", &["drafts:write".to_owned()], Some(7)).await?;

    let stored = Credential::find(issued.credential.id).await?.or_abort(500)?;
    assert_eq!(stored.token_hash, app::support::digest::secret_hash(&issued.token));
    assert_ne!(stored.token_hash, issued.token);
    assert!(issued.token.starts_with("efm_u_") && issued.token.len() == 50);
    assert_eq!(stored.prefix, issued.token[..12]);
    assert!(
        !serde_json::to_string(&stored)?.contains(&stored.token_hash),
        "the hash never serializes"
    );

    let row = laravel::db::query!("SELECT * FROM credentials WHERE id = {stored.id}")
        .select_one()
        .await?
        .or_abort(500)?;
    for column in ["name", "prefix", "token_hash"] {
        let value: String = row.try_get(column)?;
        assert_ne!(value, issued.token, "{column} holds the token");
    }

    Ok(())
}

#[laravel::test]
async fn expired_and_revoked_tokens_are_refused(app: Application) -> laravel::Result<()> {
    let _disk = storage::fake("s3")?;
    let fx = fixture().await;
    let url = fx.feature_url("/drafts");
    app.post(&url)
        .token(&fx.engineer_token)
        .json(source_bundle("1.0.0"))
        .await
        .assert_created();

    app.travel(91.days());
    app.post(&url)
        .token(&fx.engineer_token)
        .json(source_bundle("1.0.1"))
        .await
        .assert_unauthorized();
    app.travel_back();

    let member = Member::of(&fx.engineer, fx.organization.id).await?;
    let issued =
        credentials::issue_user_token(&member, &Trace::new(), "ci", &["drafts:write".to_owned()], None).await?;
    app.post(&url)
        .token(&issued.token)
        .json(source_bundle("1.0.2"))
        .await
        .assert_created();
    credentials::revoke(&member, &Trace::new(), issued.credential.id).await?;
    app.post(&url)
        .token(&issued.token)
        .json(source_bundle("1.0.3"))
        .await
        .assert_unauthorized();
    app.assert_database_has(
        "audit_events",
        json!({ "action": "credential.revoked", "subject_id": issued.credential.id.to_string() }),
    )
    .await;

    Ok(())
}

#[laravel::test]
async fn each_credential_kind_reaches_only_its_own_endpoints(app: Application) -> laravel::Result<()> {
    let fx = fixture().await;

    app.post(fx.feature_url("/drafts"))
        .token(&fx.runtime_token)
        .json(source_bundle("1.0.0"))
        .await
        .assert_forbidden();
    app.post(fx.feature_url("/drafts"))
        .token(&fx.worker_token)
        .json(source_bundle("1.0.0"))
        .await
        .assert_forbidden();
    app.post("/api/v1/build-worker/lease")
        .token(&fx.engineer_token)
        .json(json!({ "workerId": "w" }))
        .await
        .assert_forbidden();
    app.post("/api/v1/build-worker/lease")
        .token(&fx.runtime_token)
        .json(json!({ "workerId": "w" }))
        .await
        .assert_forbidden();
    app.get("/api/v1/runtime/snapshots/latest")
        .token(&fx.engineer_token)
        .await
        .assert_forbidden();
    app.get("/api/v1/runtime/snapshots/latest")
        .token(&fx.worker_token)
        .await
        .assert_forbidden();

    Ok(())
}

#[laravel::test]
async fn a_runtime_credential_without_its_scope_is_refused(app: Application) -> laravel::Result<()> {
    let fx = fixture().await;
    let mut runtime = Credential::first_where(Credential::kind.eq(CredentialKind::Runtime))
        .await?
        .or_abort(500)?;
    update!(runtime {
        scopes: app::support::names::Names::default()
    })
    .await?;

    app.get("/api/v1/runtime/snapshots/latest")
        .token(&fx.runtime_token)
        .await
        .assert_forbidden();

    Ok(())
}

#[laravel::test]
async fn token_scopes_narrow_what_a_role_allows(app: Application) -> laravel::Result<()> {
    let _disk = storage::fake("s3")?;
    let fx = fixture().await;
    let builds_only = token(&fx.engineer, &fx.organization, &["builds:write"]).await;

    app.post(fx.feature_url("/drafts"))
        .token(&builds_only)
        .json(source_bundle("1.0.0"))
        .await
        .assert_forbidden();
    app.post(fx.feature_url("/drafts"))
        .token(&fx.engineer_token)
        .json(source_bundle("1.0.0"))
        .await
        .assert_created();

    Ok(())
}

#[laravel::test]
async fn roles_decide_who_pushes_approves_and_installs(app: Application) -> laravel::Result<()> {
    let _disk = storage::fake("s3")?;
    let fx = fixture().await;
    let contract = activate_contract(&app, &fx).await;
    let (run, artifact) = build_artifact(&app, &fx, &contract, "1.1.0").await;

    app.post(fx.feature_url("/drafts"))
        .token(&fx.viewer_token)
        .json(source_bundle("2.0.0"))
        .await
        .assert_forbidden();
    app.post(fx.feature_url("/drafts"))
        .token(&fx.publisher_token)
        .json(source_bundle("2.0.0"))
        .await
        .assert_forbidden();
    app.post(fx.env_url("/contracts"))
        .token(&fx.viewer_token)
        .json(contract_bundle(&fx))
        .await
        .assert_forbidden();
    app.post(fx.env_url(&format!("/contracts/{contract}/activate")))
        .token(&fx.engineer_token)
        .await
        .assert_forbidden();

    for token in [&fx.engineer_token, &fx.viewer_token] {
        app.post(format!("/api/v1/builds/{run}/approve"))
            .token(token)
            .json(json!({ "artifactDigest": artifact }))
            .await
            .assert_forbidden();
    }
    approve(&app, &fx, run, &artifact).await;

    for token in [&fx.engineer_token, &fx.viewer_token] {
        app.put(fx.installation_url("tenant-a", ""))
            .token(token)
            .json(json!({ "artifactDigest": artifact, "grants": [], "collections": [] }))
            .await
            .assert_forbidden();
    }
    app.get(format!("/api/v1/builds/{run}"))
        .token(&fx.viewer_token)
        .await
        .assert_ok()
        .assert_json(json!({ "state": "succeeded" }));

    Ok(())
}

#[laravel::test]
async fn tokens_follow_the_users_current_membership(app: Application) -> laravel::Result<()> {
    let fx = fixture().await;
    laravel::db::query!("DELETE FROM memberships WHERE user_id = {fx.engineer.id}")
        .delete()
        .await?;

    app.post(fx.feature_url("/drafts"))
        .token(&fx.engineer_token)
        .json(source_bundle("1.0.0"))
        .await
        .assert_unauthorized();

    Ok(())
}

#[laravel::test]
async fn tokens_cannot_carry_scopes_of_another_kind(_app: Application) -> laravel::Result<()> {
    let fx = fixture().await;
    let member = Member::of(&fx.owner, fx.organization.id).await?;

    let error = credentials::issue_user_token(&member, &Trace::new(), "x", &["runtime:sync".to_owned()], None)
        .await
        .err()
        .or_abort(500)?;
    assert_eq!(error.status(), StatusCode::UNPROCESSABLE_ENTITY);

    Ok(())
}
