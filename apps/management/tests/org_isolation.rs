//! Organization isolation: every route resolves its scope from the credential, so another
//! organization's apps, builds, installations and blobs are 404, even under the same slugs.

mod support;

use app::models::{DeploymentSnapshot, Environment};
use laravel::storage;
use laravel::testing::prelude::*;
use support::*;

#[laravel::test]
async fn user_routes_do_not_reach_another_organization(app: Application) -> laravel::Result<()> {
    let _disk = storage::fake("s3")?;
    let ours = fixture_named("acme", "fieldservice").await;
    let theirs = fixture_named("globex", "billing").await;
    let (contract, run, artifact) = approved_artifact(&app, &theirs, "1.1.0").await;
    install(&app, &theirs, "tenant-a", &artifact).await.assert_ok();

    // Their app's paths do not exist for our tokens...
    app.post(theirs.env_url("/contracts"))
        .token(&ours.owner_token)
        .json(contract_bundle(&theirs))
        .await
        .assert_not_found();
    app.post(theirs.feature_url("/drafts"))
        .token(&ours.owner_token)
        .json(source_bundle("9.0.0"))
        .await
        .assert_not_found();
    app.put(theirs.installation_url("tenant-a", ""))
        .token(&ours.owner_token)
        .json(json!({ "artifactDigest": artifact, "grants": [], "collections": [] }))
        .await
        .assert_not_found();
    app.get("/api/v1/runtime/snapshots/latest")
        .token(&ours.runtime_token)
        .await
        .assert_not_found();

    // ...and ids from the other organization are not found.
    app.get(format!("/api/v1/builds/{run}"))
        .token(&ours.owner_token)
        .await
        .assert_not_found();
    app.post(format!("/api/v1/builds/{run}/approve"))
        .token(&ours.owner_token)
        .json(json!({ "artifactDigest": artifact }))
        .await
        .assert_not_found();

    // Our app has no such contract, feature or installation even though theirs do.
    app.post(ours.env_url(&format!("/contracts/{contract}/activate")))
        .token(&ours.owner_token)
        .await
        .assert_not_found();
    app.post(ours.feature_url("/drafts/1/builds"))
        .token(&ours.owner_token)
        .json(json!({ "environment": "development" }))
        .await
        .assert_not_found();
    app.put(ours.installation_url("tenant-a", ""))
        .token(&ours.owner_token)
        .json(json!({ "artifactDigest": artifact, "grants": [], "collections": [] }))
        .await
        .assert_not_found();
    app.post(ours.installation_url("tenant-a", "/disable"))
        .token(&ours.owner_token)
        .json(json!({ "reason": "x" }))
        .await
        .assert_not_found();
    app.post(ours.installation_url("tenant-a", "/rollback"))
        .token(&ours.owner_token)
        .json(json!({ "reason": "x" }))
        .await
        .assert_not_found();

    Ok(())
}

#[laravel::test]
async fn runtime_credentials_only_sync_their_own_environment(app: Application) -> laravel::Result<()> {
    let _disk = storage::fake("s3")?;
    let ours = fixture_named("acme", "fieldservice").await;
    let theirs = fixture_named("globex", "billing").await;
    let (_, _, artifact) = approved_artifact(&app, &theirs, "1.1.0").await;
    install(&app, &theirs, "tenant-a", &artifact).await.assert_ok();
    activate_contract(&app, &ours).await;

    let ui = canonical(&serde_json::from_str(UI_PANEL)?);
    app.get(format!("/api/v1/runtime/artifacts/{artifact}"))
        .token(&ours.runtime_token)
        .await
        .assert_not_found();
    app.get(format!("/api/v1/runtime/blobs/{}", digest(&ui)))
        .token(&ours.runtime_token)
        .await
        .assert_not_found();
    app.get(format!("/api/v1/runtime/artifacts/{artifact}"))
        .token(&theirs.runtime_token)
        .await
        .assert_ok();

    let ours_latest = app
        .get("/api/v1/runtime/snapshots/latest")
        .token(&ours.runtime_token)
        .await;
    ours_latest.assert_ok();
    assert_eq!(
        ours_latest.json()["snapshot"]["payload"]["environment"]["id"],
        ours.environment.id.to_string()
    );
    assert_eq!(ours_latest.json()["snapshot"]["payload"]["installations"], json!([]));

    Ok(())
}

#[laravel::test]
async fn a_second_environment_of_the_same_app_is_separate(app: Application) -> laravel::Result<()> {
    let _disk = storage::fake("s3")?;
    let fx = fixture().await;
    let (_, _, artifact) = approved_artifact(&app, &fx, "1.1.0").await;
    install(&app, &fx, "tenant-a", &artifact).await.assert_ok();

    let production = laravel::model::create!(Environment {
        application_id: fx.application.id,
        name: "production",
    })
    .await?;
    let owner = app::actions::access::Member::of(&fx.owner, fx.organization.id).await?;
    let token =
        app::actions::credentials::issue_runtime(&owner, &app::actions::access::Trace::new(), &production, "prod")
            .await?
            .token;

    app.get("/api/v1/runtime/snapshots/latest")
        .token(&token)
        .await
        .assert_not_found();
    app.get(format!("/api/v1/runtime/artifacts/{artifact}"))
        .token(&token)
        .await
        .assert_not_found();
    assert_eq!(
        DeploymentSnapshot::query()
            .filter(DeploymentSnapshot::environment_id.eq(production.id))
            .count()
            .await?,
        0
    );

    Ok(())
}
