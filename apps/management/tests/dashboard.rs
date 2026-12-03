//! The dashboard overview: per organization of the signed-in user, its environments' desired and
//! acknowledged generations, what waits for approval, recent builds and activity, and never
//! anything of an organization the user is not a member of.

mod support;

use app::models::{Membership, Role, RuntimeInstance, RuntimeState, User};
use laravel::model::create;
use laravel::storage;
use laravel::testing::prelude::*;
use serde_json::Value;
use support::*;

#[laravel::test]
async fn the_overview_shows_each_environment_and_what_waits(app: Application) -> laravel::Result<()> {
    let _disk = storage::fake("s3")?;
    let fx = fixture().await;
    let (contract, _, installed) = approved_artifact(&app, &fx, "1.1.0").await;
    install(&app, &fx, "tenant-a", &installed).await.assert_ok();
    let (pending_run, pending) = build_artifact(&app, &fx, &contract, "1.2.0").await;
    let now = laravel::now();
    create!(RuntimeInstance {
        environment_id: fx.environment.id,
        instance_id: "runtime-1",
        runtime_version: "0.1.0",
        state: RuntimeState::Active,
        active_generation: Some(1_i64),
        observed_at: now.clone(),
        last_seen_at: now,
    })
    .await?;

    app.get("/dashboard")
        .acting_as(&fx.publisher)
        .await
        .assert_ok()
        .assert_inertia()
        .component("Dashboard")
        .has_count("overview", 1)
        .scope("overview.0", |org| {
            org.equals("slug", "acme")
                .equals("role", "publisher")
                .equals("canApprove", true)
                .has_count("applications", 1)
                .equals("applications.0.slug", "fieldservice")
                .equals("applications.0.featureCount", 1)
                .has_count("applications.0.environments", 1)
                .scope("applications.0.environments.0", |env| {
                    env.equals("name", fx.environment.name.as_str())
                        .equals("isTest", true)
                        .equals("pendingPublications", 0)
                        .has("leaseSeconds")
                        .equals("activeContract", contract.as_str())
                        .satisfies("desired.generation", |generation: i64| generation >= 1)
                        .has("desired.notAfter")
                        .equals("tenantCount", 2)
                        .equals("enabledInstallations", 1)
                        .has_count("runtimes", 1)
                        .equals("runtimes.0.instanceId", "runtime-1")
                        .equals("runtimes.0.state", "active")
                        .equals("runtimes.0.activeGeneration", 1)
                        .etc()
                })
                .has_count("awaitingApproval", 1)
                .equals("awaitingApproval.0.digest", pending.as_str())
                .equals("awaitingApproval.0.version", "1.2.0")
                .equals("awaitingApproval.0.feature", FEATURE)
                .equals("awaitingApproval.0.buildRunId", pending_run.to_string().as_str())
                .has_count("recentBuilds", 2)
                .satisfies("recentBuilds", |builds: Vec<Value>| {
                    builds.iter().any(|build| build["id"] == pending_run.to_string())
                        && builds.iter().all(|build| build["state"] == "succeeded")
                })
                .has_count_in("activity", 1..=12)
                .each("activity", |event| {
                    event
                        .has("action")
                        .has("actor")
                        .missing("current")
                        .missing("previous")
                        .etc()
                })
                .etc()
        });

    // A viewer sees the same overview but may not approve.
    app.get("/dashboard")
        .acting_as(&fx.viewer)
        .await
        .assert_inertia()
        .equals("overview.0.role", "viewer")
        .equals("overview.0.canApprove", false)
        .has_count("overview.0.awaitingApproval", 1);
    Ok(())
}

#[laravel::test]
async fn the_overview_never_shows_another_organization(app: Application) -> laravel::Result<()> {
    let _disk = storage::fake("s3")?;
    let ours = fixture_named("acme", "fieldservice").await;
    let theirs = fixture_named("globex", "billing").await;
    let contract = activate_contract(&app, &theirs).await;
    let (their_run, their_artifact) = build_artifact(&app, &theirs, &contract, "9.9.9").await;

    let excludes_theirs = |overview: Value| {
        let text = overview.to_string();
        !text.contains(&their_artifact)
            && !text.contains(&their_run.to_string())
            && !text.contains(&contract)
            && !text.contains("globex")
            && !text.contains("billing")
    };
    for user in [&ours.owner, &ours.engineer, &ours.publisher, &ours.viewer] {
        app.get("/dashboard")
            .acting_as(user)
            .await
            .assert_inertia()
            .has_count("overview", 1)
            .equals("overview.0.slug", "acme")
            .has_count("overview.0.awaitingApproval", 0)
            .has_count("overview.0.recentBuilds", 0)
            .satisfies("overview", excludes_theirs);
    }

    // A member of both sees both, each with only its own builds.
    create!(Membership {
        organization_id: theirs.organization.id,
        user_id: ours.viewer.id,
        role: Role::Viewer
    })
    .await?;
    app.get("/dashboard")
        .acting_as(&ours.viewer)
        .await
        .assert_inertia()
        .has_count("overview", 2)
        .equals("overview.0.slug", "acme")
        .has_count("overview.0.awaitingApproval", 0)
        .satisfies("overview.0", excludes_theirs)
        .equals("overview.1.slug", "globex")
        .equals("overview.1.applications.0.slug", "billing")
        .equals("overview.1.awaitingApproval.0.digest", their_artifact.as_str())
        .equals("overview.1.recentBuilds.0.id", their_run.to_string().as_str());

    // Someone in no organization sees an empty overview.
    let stranger = User::factory().create().await?;
    app.get("/dashboard")
        .acting_as(&stranger)
        .await
        .assert_inertia()
        .component("Dashboard")
        .has_count("overview", 0);
    Ok(())
}
