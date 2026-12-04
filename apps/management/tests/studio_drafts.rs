#![allow(clippy::unwrap_used)]

mod support;

use app::actions::access::{Member, Trace};
use app::actions::{credentials, studio};
use app::models::{AuditEvent, BuildRun, Environment, ExternalTenant, Feature, FeatureDraft};
use app::support::blobs;
use eachform_protocol::SourceBundle;
use laravel::db;
use laravel::model::create;
use laravel::storage;
use laravel::str::{self, Uuid};
use laravel::testing::prelude::*;
use serde_json::{Value, json};
use support::{Fixture, approved_artifact, fixture, fixture_named, install, source_bundle};

const DRAFTS: &str = "/api/v1/studio/drafts";

async fn broker(fx: &Fixture, environment: &Environment, tenant: &str) -> laravel::Result<String> {
    let member = Member::of(&fx.owner, fx.organization.id).await?;
    let trace = Trace::new();
    studio::set_eligibility(&member, &trace, &fx.application.slug, &environment.name, tenant, true).await?;
    Ok(
        credentials::issue_studio_broker(&member, &trace, environment, "Fixture tests")
            .await?
            .token,
    )
}

async fn session(app: &Application, broker: &str, tenant: &str) -> String {
    let response = app
        .post("/api/v1/studio/sessions")
        .token(broker)
        .json(json!({
            "tenantExternalId": tenant,
            "actorId": "host-admin",
            "role": "admin",
            "nonce": str::uuid7().to_string(),
            "audience": "studio",
        }))
        .await;
    response.assert_created();
    response.json()["token"].as_str().unwrap().to_owned()
}

async fn save(app: &Application, broker: &str, tenant: &str) -> Value {
    let response = app.post(DRAFTS).token(&session(app, broker, tenant).await).await;
    response.assert_created();
    response.json()
}

#[laravel::test]
async fn a_fixture_draft_is_idempotent_and_visible_only_in_its_tenant_scope(app: Application) -> laravel::Result<()> {
    let _disk = storage::fake("s3")?;
    let fx = fixture().await;
    let tenant_a = broker(&fx, &fx.environment, "tenant-a").await?;
    let tenant_b = broker(&fx, &fx.environment, "tenant-b").await?;
    let staging = create!(Environment {
        application_id: fx.application.id,
        name: "staging",
        is_test: true,
    })
    .await?;
    create!(ExternalTenant {
        environment_id: staging.id,
        external_id: "tenant-a",
    })
    .await?;
    let other_environment = broker(&fx, &staging, "tenant-a").await?;
    let other_fx = fixture_named("other-org", "other-app").await;
    let other_app = broker(&other_fx, &other_fx.environment, "tenant-a").await?;

    app.post(DRAFTS)
        .token(&session(&app, &tenant_a, "tenant-a").await)
        .json(source_bundle("1.0.0"))
        .await
        .assert_status(413);
    app.post(DRAFTS)
        .token(&session(&app, &tenant_a, "tenant-a").await)
        .json(json!({ "tenantId": "tenant-b" }))
        .await
        .assert_unprocessable();
    assert_eq!(Feature::query().count().await?, 0);

    let created = save(&app, &tenant_a, "tenant-a").await;
    let draft_id: Uuid = created["draftId"].as_str().unwrap().parse()?;
    let slug = created["slug"].as_str().unwrap();
    let source_digest = created["sourceDigest"].as_str().unwrap();
    let url = format!("{DRAFTS}/{draft_id}");
    assert_eq!(created.as_object().unwrap().len(), 5);
    assert_eq!(created["revision"], 1);
    assert!(Feature::is_studio_slug(slug));

    let draft = FeatureDraft::find(draft_id).await?.unwrap();
    let feature = Feature::find(draft.feature_id).await?.unwrap();
    assert_eq!(created["featureId"], json!(feature.id));
    assert_eq!(feature.application_id, fx.application.id);
    assert_eq!(feature.owner_environment_id, Some(fx.environment.id));
    let owner_tenant = ExternalTenant::find(feature.owner_tenant_id.unwrap()).await?.unwrap();
    assert_eq!(owner_tenant.external_id, "tenant-a");
    assert_eq!(draft.author_id, None);
    assert_eq!(draft.tenant_actor_id.as_deref(), Some("host-admin"));

    let bytes = blobs::get(source_digest).await?;
    let bundle: SourceBundle = eachform_protocol::decode(&bytes)?;
    assert_eq!(bundle.feature, slug);
    assert_eq!(bundle.files.len(), 1);
    let manifest: Value = serde_json::from_slice(&bundle.file("feature.json").unwrap())?;
    assert_eq!(manifest["id"], slug);

    let retried = app
        .post(DRAFTS)
        .token(&session(&app, &tenant_a, "tenant-a").await)
        .json(json!({}))
        .await;
    retried.assert_ok();
    assert_eq!(retried.json(), created);
    assert_eq!(
        AuditEvent::query()
            .filter(AuditEvent::action.eq("studio.draft.created"))
            .count()
            .await?,
        1,
    );
    let read = app.get(&url).token(&session(&app, &tenant_a, "tenant-a").await).await;
    read.assert_ok();
    assert_eq!(read.json(), created);

    for (broker, tenant) in [
        (&tenant_b, "tenant-b"),
        (&other_environment, "tenant-a"),
        (&other_app, "tenant-a"),
    ] {
        app.get(&url)
            .token(&session(&app, broker, tenant).await)
            .await
            .assert_not_found();
    }
    let another_draft = save(&app, &tenant_b, "tenant-b").await;
    assert_ne!(created["featureId"], another_draft["featureId"]);
    assert_ne!(created["draftId"], another_draft["draftId"]);
    assert_ne!(created["slug"], another_draft["slug"]);
    assert_ne!(created["sourceDigest"], another_draft["sourceDigest"]);
    assert_eq!(FeatureDraft::query().count().await?, 2);
    assert_eq!(BuildRun::query().count().await?, 0);

    Ok(())
}

#[laravel::test]
async fn provider_and_worker_paths_preserve_the_provider_lifecycle_and_refuse_studio_drafts(
    app: Application,
) -> laravel::Result<()> {
    let _disk = storage::fake("s3")?;
    let fx = fixture().await;
    let broker = broker(&fx, &fx.environment, "tenant-a").await?;
    let created = save(&app, &broker, "tenant-a").await;
    let slug = created["slug"].as_str().unwrap();
    let draft: Uuid = created["draftId"].as_str().unwrap().parse()?;
    let source = created["sourceDigest"].as_str().unwrap();
    let cli = format!("/api/v1/apps/{}/features/{slug}", fx.application.slug);
    let console = format!(
        "/orgs/{}/apps/{}/features/{slug}",
        fx.organization.slug, fx.application.slug
    );

    for url in [
        console.clone(),
        format!("{console}/drafts/1"),
        format!("{console}/drafts/1/preview"),
    ] {
        app.get(url).acting_as(&fx.owner).await.assert_not_found();
    }
    app.post(format!("{cli}/drafts"))
        .token(&fx.engineer_token)
        .json(json!({}))
        .await
        .assert_not_found();
    app.post(format!("{cli}/drafts/1/builds"))
        .token(&fx.engineer_token)
        .json(json!({ "environment": fx.environment.name }))
        .await
        .assert_not_found();
    app.post(format!("/api/v1/builds/{draft}/approve"))
        .token(&fx.publisher_token)
        .json(json!({ "artifactDigest": source }))
        .await
        .assert_not_found();
    app.put(fx.env_url(&format!("/installations/tenant-a/{slug}")))
        .token(&fx.publisher_token)
        .json(json!({ "artifactDigest": source, "grants": [], "collections": [] }))
        .await
        .assert_not_found();
    app.post("/api/v1/build-worker/lease")
        .token(&fx.worker_token)
        .json(json!({ "workerId": "worker-1" }))
        .await
        .assert_no_content();

    let (_, _, artifact) = approved_artifact(&app, &fx, "1.0.0").await;
    install(&app, &fx, "tenant-a", &artifact).await.assert_successful();
    app.get(format!("/api/v1/runtime/blobs/{source}"))
        .token(&fx.runtime_token)
        .await
        .assert_not_found();
    let provider_draft_id = FeatureDraft::query()
        .filter(FeatureDraft::tenant_actor_id.is_null())
        .first()
        .await?
        .unwrap()
        .id;
    app.get(format!("{DRAFTS}/{provider_draft_id}"))
        .token(&session(&app, &broker, "tenant-a").await)
        .await
        .assert_not_found();
    app.post(DRAFTS).token(&fx.owner_token).await.assert_unauthorized();

    let application_id = fx.application.id;
    let feature_id: Uuid = created["featureId"].as_str().unwrap().parse()?;
    let refused = db::transaction(async |_| {
        create!(BuildRun {
            application_id,
            draft_id: Some(draft)
        })
        .await
    })
    .await
    .unwrap_err();
    assert!(db::is_check_violation(&refused));
    let refused = db::transaction(async |_| {
        db::query!("UPDATE features SET owner_tenant_id = NULL, owner_environment_id = NULL WHERE id = {feature_id}")
            .statement()
            .await
    })
    .await
    .unwrap_err();
    assert!(db::is_check_violation(&refused));
    Ok(())
}
