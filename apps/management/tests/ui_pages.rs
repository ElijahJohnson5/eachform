//! The management UI's pages: which component each renders and the wire shape of the props the
//! TypeScript page types (resources/js/pages, resources/js/types) rely on.

mod support;

use app::models::{RuntimeInstance, RuntimeState};
use laravel::model::create;
use laravel::testing::prelude::*;
use serde_json::{Map, Value};
use support::{FEATURE, Fixture, approved_artifact, fixture, install, push_draft};

fn org(fx: &Fixture, rest: &str) -> String {
    format!("/orgs/{}{rest}", fx.organization.slug)
}

fn app_url(fx: &Fixture, rest: &str) -> String {
    org(fx, &format!("/apps/{}{rest}", fx.application.slug))
}

fn env(fx: &Fixture, rest: &str) -> String {
    app_url(fx, &format!("/environments/{}{rest}", fx.environment.name))
}

fn feature(fx: &Fixture, rest: &str) -> String {
    app_url(fx, &format!("/features/{FEATURE}{rest}"))
}

#[laravel::test]
async fn pages_carry_the_role_and_what_it_may_do(app: Application) -> laravel::Result<()> {
    let fx = fixture().await;

    app.get(org(&fx, ""))
        .acting_as(&fx.owner)
        .await
        .assert_inertia()
        .component("organizations/Show")
        .equals("org.slug", "acme")
        .equals("org.role", "owner")
        .equals("org.can.manageEnvironments", true)
        .equals("org.can.manageMembers", true)
        .equals("applicationCount", 1)
        .equals("applications.0.slug", "fieldservice")
        .has_count("organizations", 1)
        .equals("auth.id", fx.owner.id);

    app.get(org(&fx, ""))
        .acting_as(&fx.engineer)
        .await
        .assert_inertia()
        .equals("org.role", "engineer")
        .equals("org.can.pushDrafts", true)
        .equals("org.can.approve", false)
        .equals("org.can.install", false)
        .equals("org.can.manageMembers", false);

    app.get(org(&fx, ""))
        .acting_as(&fx.publisher)
        .await
        .assert_inertia()
        .equals("org.can.approve", true)
        .equals("org.can.activateContracts", true)
        .equals("org.can.pushDrafts", false);

    app.get(org(&fx, ""))
        .acting_as(&fx.viewer)
        .await
        .assert_inertia()
        .scope("org.can", |can| {
            can.equals("registerContracts", false)
                .equals("activateContracts", false)
                .equals("pushDrafts", false)
                .equals("startBuilds", false)
                .equals("approve", false)
                .equals("install", false)
                .equals("manageCredentials", false)
                .equals("manageEnvironments", false)
                .equals("manageMembers", false)
        });
    Ok(())
}

#[laravel::test]
async fn the_application_and_environment_pages_show_status(app: Application) -> laravel::Result<()> {
    let fx = fixture().await;
    let (contract, _, artifact) = approved_artifact(&app, &fx, "1.0.0").await;
    install(&app, &fx, "tenant-a", &artifact).await.assert_ok();
    let now = laravel::now().timestamp();
    create!(RuntimeInstance {
        environment_id: fx.environment.id,
        instance_id: "runtime-1",
        runtime_version: "0.1.0",
        state: RuntimeState::Active,
        active_generation: Some(1_i64),
        observed_at: now,
        last_seen_at: now,
    })
    .await?;

    app.get(app_url(&fx, ""))
        .acting_as(&fx.viewer)
        .await
        .assert_inertia()
        .component("applications/Show")
        .equals("app.slug", "fieldservice")
        .equals("environments.0.name", "development")
        .equals("environments.0.isTest", true)
        .equals("features.0.slug", FEATURE);

    app.get(env(&fx, ""))
        .acting_as(&fx.viewer)
        .await
        .assert_inertia()
        .component("environments/Show")
        .equals("activeContract", contract.as_str())
        .has("desired.generation")
        .has("desired.notAfter")
        .equals("pendingPublications", 0)
        .equals("instances.0.instance_id", "runtime-1")
        .equals("instances.0.state", "active")
        .has_count("tenants", 2)
        .equals("lease.min", 60);
    Ok(())
}

#[laravel::test]
async fn contracts_list_and_show_their_catalog(app: Application) -> laravel::Result<()> {
    let fx = fixture().await;
    let (contract, _, _) = approved_artifact(&app, &fx, "1.0.0").await;

    app.get(env(&fx, "/contracts"))
        .acting_as(&fx.viewer)
        .await
        .assert_inertia()
        .component("contracts/Index")
        .equals("contracts.0.digest", contract.as_str())
        .equals("contracts.0.active", true)
        .missing("contracts.0.bundle");

    app.get(env(&fx, &format!("/contracts/{contract}")))
        .acting_as(&fx.viewer)
        .await
        .assert_inertia()
        .component("contracts/Show")
        .equals("contract.active", true)
        .satisfies("bundle.slots", |slots: Map<String, Value>| {
            slots.contains_key("job.details.sidebar")
        })
        .has("bundle.resources")
        .has("bundle.schemas.JobView");

    app.get(env(&fx, &format!("/contracts/sha256:{}", "0".repeat(64))))
        .acting_as(&fx.viewer)
        .await
        .assert_not_found();
    Ok(())
}

#[laravel::test]
async fn the_feature_page_lists_drafts_builds_and_releases(app: Application) -> laravel::Result<()> {
    let fx = fixture().await;
    let (_, run, artifact) = approved_artifact(&app, &fx, "1.0.0").await;

    app.get(feature(&fx, ""))
        .acting_as(&fx.viewer)
        .await
        .assert_inertia()
        .component("features/Show")
        .equals("feature.slug", FEATURE)
        .equals("drafts.0.revision", 1)
        .has("drafts.0.sourceDigest")
        .equals("builds.0.id", run.to_string())
        .equals("builds.0.state", "succeeded")
        .equals("builds.0.revision", 1)
        .equals("builds.0.environment", "development")
        .equals("releases.0.digest", artifact.as_str())
        .equals("releases.0.approved", true)
        .equals("releases.0.permissions", json!(["inspections.write", "jobs.read"]))
        .equals("releases.0.collections", json!(["inspections"]))
        .equals("releases.0.evidence.outcome", "succeeded")
        .equals("environments.0.hasActiveContract", true);
    Ok(())
}

#[laravel::test]
async fn a_draft_shows_its_files_and_diffs_with_another(app: Application) -> laravel::Result<()> {
    let fx = fixture().await;
    push_draft(&app, &fx, "1.0.0").await;
    push_draft(&app, &fx, "1.1.0").await;

    app.get(feature(&fx, "/drafts/2"))
        .acting_as(&fx.viewer)
        .await
        .assert_inertia()
        .component("drafts/Show")
        .equals("draft.revision", 2)
        .satisfies("files", |files: Map<String, Value>| {
            files["ui/inspection-panel.json"]
                .as_str()
                .is_some_and(|text| text.contains("\"stack\""))
        })
        .equals("manifest.version", "1.1.0")
        .equals("revisions", json!([2, 1]));

    app.get(feature(&fx, "/drafts/2/diff"))
        .acting_as(&fx.viewer)
        .await
        .assert_inertia()
        .component("drafts/Diff")
        .equals("base.revision", 1)
        .equals("compared.revision", 2)
        .satisfies("base.files", |files: Map<String, Value>| {
            files["feature.json"]
                .as_str()
                .is_some_and(|text| text.contains("1.0.0"))
        })
        .satisfies("compared.files", |files: Map<String, Value>| {
            files["feature.json"]
                .as_str()
                .is_some_and(|text| text.contains("1.1.0"))
        });

    app.get(feature(&fx, "/drafts/2/diff?against=2"))
        .acting_as(&fx.viewer)
        .await
        .assert_inertia()
        .equals("base.revision", 2);

    app.get(feature(&fx, "/drafts/9"))
        .acting_as(&fx.viewer)
        .await
        .assert_not_found();
    Ok(())
}

#[laravel::test]
async fn previews_carry_trees_and_the_contract_but_no_host_data(app: Application) -> laravel::Result<()> {
    let fx = fixture().await;
    let (contract, _, artifact) = approved_artifact(&app, &fx, "1.0.0").await;

    app.get(feature(&fx, "/drafts/1/preview"))
        .acting_as(&fx.viewer)
        .await
        .assert_inertia()
        .component("previews/Show")
        .equals("source.kind", "draft")
        .equals("source.revision", 1)
        .equals("panels.0.slot", "job.details.sidebar")
        .equals("panels.0.path", "ui/inspection-panel.json")
        .has("panels.0.tree.root")
        .equals("environment", "development")
        .equals("contract.digest", contract.as_str())
        .satisfies("contract.resources", |resources: Map<String, Value>| {
            resources.contains_key("jobs.get")
        })
        .has("storage.collections");

    app.get(app_url(&fx, &format!("/artifacts/{artifact}/preview")))
        .acting_as(&fx.viewer)
        .await
        .assert_inertia()
        .component("previews/Show")
        .equals("source.kind", "artifact")
        .equals("source.digest", artifact.as_str())
        .has("panels.0.tree.root");
    Ok(())
}

#[laravel::test]
async fn a_build_shows_its_report_and_artifact(app: Application) -> laravel::Result<()> {
    let fx = fixture().await;
    let (_, run, artifact) = approved_artifact(&app, &fx, "1.0.0").await;

    app.get(app_url(&fx, &format!("/builds/{run}")))
        .acting_as(&fx.viewer)
        .await
        .assert_inertia()
        .component("builds/Show")
        .equals("build.state", "succeeded")
        .equals("build.feature", FEATURE)
        .equals("build.revision", 1)
        .equals("report.outcome", "succeeded")
        .has("report.stages")
        .has("report.diagnostics")
        .equals("artifact.digest", artifact.as_str())
        .equals("artifact.approved", true)
        .has("artifact.signature.envelopeDigest")
        .equals("artifact.signature.keyId", "test-online")
        .missing("artifact.signature.value")
        .has_count("artifact.files", 5);
    Ok(())
}

#[laravel::test]
async fn the_installation_matrix_shows_desired_and_published_state(app: Application) -> laravel::Result<()> {
    let fx = fixture().await;
    let (_, _, artifact) = approved_artifact(&app, &fx, "1.0.0").await;
    install(&app, &fx, "tenant-a", &artifact).await.assert_ok();

    app.get(env(&fx, "/installations"))
        .acting_as(&fx.viewer)
        .await
        .assert_inertia()
        .component("installations/Index")
        .has_count("tenants", 2)
        .equals("features.0.slug", FEATURE)
        .equals("features.0.installable.0.digest", artifact.as_str())
        .equals("features.0.installable.0.compatible", true)
        .has_count("installations", 1)
        .first("installations", |cell| {
            cell.equals("tenant", "tenant-a")
                .equals("feature", FEATURE)
                .equals("artifactDigest", artifact.as_str())
                .equals("desiredState", "enabled")
                .equals("grants", json!(["jobs.read"]))
                .satisfies("carriedBy", |generation: i64| generation >= 1)
                .etc()
        });
    Ok(())
}

#[laravel::test]
async fn the_audit_log_filters_and_redacts(app: Application) -> laravel::Result<()> {
    let fx = fixture().await;
    let (_, _, artifact) = approved_artifact(&app, &fx, "1.0.0").await;
    install(&app, &fx, "tenant-a", &artifact).await.assert_ok();

    app.get(org(&fx, "/audit"))
        .acting_as(&fx.viewer)
        .await
        .assert_inertia()
        .component("audit/Index")
        .has("events.data.0.action")
        .has("events.data.0.trace_id")
        .equals("scopes.0.slug", "fieldservice");

    app.get(org(
        &fx,
        "/audit?action=installation.&app=fieldservice&environment=development",
    ))
    .acting_as(&fx.viewer)
    .await
    .assert_inertia()
    .has_count("events.data", 1)
    .equals("events.data.0.action", "installation.created")
    .equals("filters.action", "installation.");

    // Credential events never carry a token; a secret-looking key would be redacted anyway.
    app.get(org(&fx, "/audit?action=credential.issued"))
        .acting_as(&fx.viewer)
        .await
        .assert_inertia()
        .each("events.data", |event| event.missing("current.token").etc());

    app.get(org(&fx, "/audit?app=no-such-app"))
        .acting_as(&fx.viewer)
        .await
        .assert_inertia()
        .has_count("events.data", 0);
    Ok(())
}

#[laravel::test]
async fn credential_pages_never_send_secrets(app: Application) -> laravel::Result<()> {
    let fx = fixture().await;

    let page = app.get(env(&fx, "/credentials")).acting_as(&fx.owner).await;
    assert!(!page.text().contains(&fx.runtime_token), "the runtime token leaked");
    page.assert_inertia()
        .component("environments/Credentials")
        .has_count("credentials", 1)
        .missing("credentials.0.token_hash")
        .missing("issued");

    let guide = app.get(env(&fx, "/guide")).acting_as(&fx.viewer).await;
    assert!(!guide.text().contains(&fx.runtime_token), "the guide leaked a token");
    guide
        .assert_inertia()
        .component("environments/Guide")
        .has_count("runtimeCredentials", 1)
        .equals("environmentId", fx.environment.id.to_string());

    let tokens = app.get(org(&fx, "/tokens")).acting_as(&fx.owner).await;
    assert!(!tokens.text().contains(&fx.owner_token));
    tokens
        .assert_inertia()
        .component("tokens/Index")
        // Owners see every member's CLI tokens; the fixture minted one per role.
        .has_count("tokens", 4)
        .missing("tokens.0.token_hash");

    app.get(org(&fx, "/tokens"))
        .acting_as(&fx.engineer)
        .await
        .assert_inertia()
        .has_count("tokens", 1)
        .equals("tokens.0.user_id", fx.engineer.id);
    Ok(())
}

#[laravel::test]
async fn the_members_page_lists_roles(app: Application) -> laravel::Result<()> {
    let fx = fixture().await;
    app.get(org(&fx, "/members"))
        .acting_as(&fx.viewer)
        .await
        .assert_inertia()
        .component("members/Index")
        .has_count("members", 4)
        .equals("currentUserId", fx.viewer.id)
        .missing("invited")
        .each("members", |member| {
            member.has("role").has("email").missing("password").etc()
        });
    Ok(())
}
