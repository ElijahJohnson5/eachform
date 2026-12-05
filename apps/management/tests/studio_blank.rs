//! New features from blank in Studio (ADR-0030): a tenant admin starts something new; the control
//! plane allocates a feature the tenant owns (generated, immutable slug; editable name) and a
//! conversation without a base; its draft builds in the tenant's scope; the first publication is
//! decided by the publish policy with `feature.added` and creates the installation; later
//! conversations refine the published revision. Another tenant never sees any of it, and the
//! database keeps a tenant's own feature in its owner's scope.

#![allow(clippy::unwrap_used)]

mod support;

use app::models::{ExternalTenant, Feature, Installation, PublicationDecision};
use laravel::db;
use laravel::storage;
use laravel::testing::prelude::*;
use serde_json::Value;
use support::blank::*;
use support::policy::{publish, use_preset};
use support::studio::session;

fn find<'a>(features: &'a [Value], slug: &str) -> Option<&'a Value> {
    features.iter().find(|feature| feature["feature"] == slug)
}

#[laravel::test]
async fn a_tenant_makes_a_new_feature_of_its_own_and_publishes_it(app: Application) -> laravel::Result<()> {
    let _disk = storage::fake("s3")?;
    let w = world(&app).await;
    use_preset(&app, &w.fx, "open").await;

    let (b, view) = blank(&app, &w, "tenant-a", "  Loaner   tools ").await;
    assert!(Feature::is_studio_slug(&b.feature), "{}", b.feature);
    assert_eq!(view["start"], "blank");
    assert_eq!(view["owner"], "tenant");
    assert_eq!(view["name"], "Loaner tools");
    assert_eq!(view["base"], Value::Null);
    assert_eq!(view["installed"], Value::Null);
    // It previews with the provider's sample people and context, and none of its records.
    assert_eq!(view["fixtures"]["feature"], json!(b.feature));
    assert_eq!(view["fixtures"]["records"], json!({}));
    assert_eq!(view["fixtures"]["pageContext"], json!({ "jobId": "job-1" }));
    assert_eq!(view["fixtures"]["samples"][0]["id"], "supervisor");

    let feature = Feature::query()
        .filter(Feature::slug.eq(b.feature.as_str()))
        .first()
        .await?
        .unwrap();
    let tenant_a = ExternalTenant::query()
        .filter(ExternalTenant::external_id.eq("tenant-a"))
        .first()
        .await?
        .unwrap();
    assert_eq!(feature.owner_tenant_id, Some(tenant_a.id));
    let listed = features(&app, &w, "tenant-a").await;
    let own = find(&listed, &b.feature).unwrap();
    assert_eq!(own["name"], "Loaner tools");
    assert_eq!(own["owner"], "tenant");
    assert_eq!(own["origin"], "tenant");
    assert_eq!(own["active"], Value::Null);

    // A draft and its build need no base: a turn or build naming one is stale.
    turn(&app, &w, "tenant-a", &b, 0, Some(&w.template_artifact), "1.0.0")
        .await
        .assert_status(409)
        .assert_json(json!({ "code": "stale_base" }));
    let (offer, artifact) = ready_blank(&app, &w, &b, "1.0.0").await;

    let (preview, asked) = publish(&app, &w.broker, "tenant-a", &offer).await;
    assert_eq!(
        preview["binding"]["document"]["origin"]["base"],
        Value::Null,
        "{preview}"
    );
    assert_eq!(preview["binding"]["document"]["base"], Value::Null);
    assert_eq!(preview["decision"]["outcome"], "permit", "{preview}");
    asked.assert_created().assert_json(json!({ "state": "deploying" }));
    let decision = PublicationDecision::query().first().await?.unwrap();
    let facts: Vec<&str> = decision.change_facts.as_ref().unwrap()["facts"]
        .as_array()
        .unwrap()
        .iter()
        .filter_map(|fact| fact["fact"].as_str())
        .collect();
    assert!(facts.contains(&"feature.added"), "{facts:?}");

    // The first publication created the installation; the blank conversation is over.
    let installation = Installation::query()
        .filter(Installation::feature_id.eq(feature.id))
        .first()
        .await?
        .unwrap();
    assert_eq!(installation.tenant_id, tenant_a.id);
    let listed = features(&app, &w, "tenant-a").await;
    let own = find(&listed, &b.feature).unwrap();
    assert_eq!(own["active"]["artifactDigest"], json!(artifact));
    assert_eq!(own["origin"], "tenant");
    turn(&app, &w, "tenant-a", &b, 1, None, "1.1.0")
        .await
        .assert_status(409)
        .assert_json(json!({ "code": "stale_base" }));

    // Later conversations refine the published revision through its lineage.
    let refine = start(&app, &w, "tenant-a", json!({ "feature": b.feature })).await;
    refine.assert_created();
    let refined = refine.json();
    assert_eq!(refined["start"], "installed");
    assert_eq!(refined["base"]["artifactDigest"], json!(artifact));
    assert_eq!(refined["base"]["origin"]["kind"], "studio_draft");
    assert_eq!(refined["base"]["plan"], plan_of(&w, &b.feature, "1.0.0"));
    assert_eq!(refined["fixtures"]["feature"], json!(b.feature));
    Ok(())
}

#[laravel::test]
async fn under_review_everything_a_new_feature_waits_and_is_approved_by_id(app: Application) -> laravel::Result<()> {
    let _disk = storage::fake("s3")?;
    let w = world(&app).await;
    let (b, _) = blank(&app, &w, "tenant-a", "Loaner tools").await;
    let (offer, _) = ready_blank(&app, &w, &b, "1.0.0").await;
    let (preview, asked) = publish(&app, &w.broker, "tenant-a", &offer).await;
    assert_eq!(preview["decision"]["outcome"], "review");
    asked
        .assert_created()
        .assert_json(json!({ "state": "awaiting_approval" }));
    let id = asked.json()["id"].as_str().unwrap().to_owned();

    // The provider sees it as the tenant's own, and approves it by id.
    let reviews = app.get(w.fx.env_url("/reviews")).token(&w.fx.viewer_token).await;
    reviews.assert_ok();
    assert!(reviews.text().contains(&b.feature), "{}", reviews.text());
    app.post(w.fx.env_url(&format!("/reviews/{id}/approve")))
        .token(&w.fx.publisher_token)
        .await
        .assert_ok()
        .assert_json(json!({ "state": "approved" }));
    let listed = features(&app, &w, "tenant-a").await;
    assert!(find(&listed, &b.feature).unwrap()["active"].is_object());
    Ok(())
}

#[laravel::test]
async fn another_tenant_never_reaches_a_tenants_new_feature(app: Application) -> laravel::Result<()> {
    let _disk = storage::fake("s3")?;
    let w = world(&app).await;
    let (b, _) = blank(&app, &w, "tenant-a", "Loaner tools").await;
    let (offer, _) = ready_blank(&app, &w, &b, "1.0.0").await;

    assert!(find(&features(&app, &w, "tenant-b").await, &b.feature).is_none());
    conversation(&app, &w, "tenant-b", &b.conversation)
        .await
        .assert_not_found();
    start(&app, &w, "tenant-b", json!({ "feature": b.feature }))
        .await
        .assert_not_found();
    turn(&app, &w, "tenant-b", &b, 1, None, "1.1.0")
        .await
        .assert_not_found();
    request_build(&app, &w, "tenant-b", &b, 1, None, "1.0.0")
        .await
        .assert_not_found();
    let token = session(&app, &w.broker, "tenant-b").await;
    app.get(format!("/api/v1/studio/offers/{offer}/preview"))
        .token(&token)
        .await
        .assert_not_found();
    let token = session(&app, &w.broker, "tenant-b").await;
    app.post(format!("/api/v1/studio/offers/{offer}/publication"))
        .token(&token)
        .json(json!({ "bindingDigest": format!("sha256:{}", "0".repeat(64)) }))
        .await
        .assert_not_found();
    let token = session(&app, &w.broker, "tenant-b").await;
    app.post(format!("/api/v1/studio/features/{}/name", b.feature))
        .token(&token)
        .json(json!({ "name": "Mine now" }))
        .await
        .assert_not_found();
    let token = session(&app, &w.broker, "tenant-b").await;
    app.post(format!("/api/v1/studio/features/{}/rollback", b.feature))
        .token(&token)
        .json(json!({ "targetArtifactDigest": w.template_artifact, "expectedArtifactDigest": w.template_artifact }))
        .await
        .assert_not_found();

    // A provider path cannot take a tenant's feature over either.
    app.post(w.fx.env_url("/studio-offers"))
        .token(&w.fx.engineer_token)
        .json(json!({ "buildId": laravel::str::uuid7(), "artifactDigest": w.template_artifact, "fixtures": {} }))
        .await
        .assert_not_found();
    Ok(())
}

#[laravel::test]
async fn the_database_keeps_a_tenants_feature_in_its_owners_scope(app: Application) -> laravel::Result<()> {
    let _disk = storage::fake("s3")?;
    let w = world(&app).await;
    let (b, _) = blank(&app, &w, "tenant-a", "Loaner tools").await;
    let (offer, _) = ready_blank(&app, &w, &b, "1.0.0").await;
    let (_, asked) = publish(&app, &w.broker, "tenant-a", &offer).await;
    let id = asked.json()["id"].as_str().unwrap().to_owned();
    app.post(w.fx.env_url(&format!("/reviews/{id}/approve")))
        .token(&w.fx.publisher_token)
        .await
        .assert_ok();
    let tenant_b = ExternalTenant::query()
        .filter(ExternalTenant::external_id.eq("tenant-b"))
        .first()
        .await?
        .unwrap()
        .id;
    let feature = Feature::query()
        .filter(Feature::slug.eq(b.feature.as_str()))
        .first()
        .await?
        .unwrap();
    let feature_id = feature.id;
    let conversation: laravel::str::Uuid = b.conversation.parse().unwrap();

    let refused = async |statement: &'static str| {
        let result = db::transaction(async |tx| tx.query(statement).statement().await.map(|_| ())).await;
        assert!(result.is_err(), "{statement} was accepted");
    };
    let moved = db::transaction(async |_| {
        db::query!("UPDATE installations SET tenant_id = {tenant_b} WHERE feature_id = {feature_id}")
            .update()
            .await
    })
    .await;
    assert!(moved.is_err(), "an installation moved to another tenant");
    let moved = db::transaction(async |_| {
        db::query!("UPDATE studio_conversations SET tenant_id = {tenant_b} WHERE id = {conversation}")
            .update()
            .await
    })
    .await;
    assert!(moved.is_err(), "a conversation moved to another tenant");
    let moved = db::transaction(async |_| {
        db::query!(
            "UPDATE features SET slug = 'studio-tenant-00000000000000000000000000000000' WHERE id = {feature_id}"
        )
        .update()
        .await
    })
    .await;
    assert!(moved.is_err(), "a tenant feature's slug changed");
    let moved = db::transaction(async |_| {
        db::query!("UPDATE features SET owner_tenant_id = {tenant_b} WHERE id = {feature_id}")
            .update()
            .await
    })
    .await;
    assert!(moved.is_err(), "a tenant feature changed owner");
    // A conversation without a base is only for a tenant's own feature.
    refused(
        "UPDATE studio_conversations SET feature_id = (SELECT id FROM features WHERE owner_tenant_id IS NULL LIMIT 1),
                base_artifact_id = NULL, base_version = NULL, base_artifact_digest = NULL, base_manifest_digest = NULL,
                base_candidate_id = NULL, base_plan_digest = NULL",
    )
    .await;
    // The name is the only thing that changes, and it stays a name.
    refused("UPDATE features SET display_name = '   ' WHERE owner_tenant_id IS NOT NULL").await;
    refused("UPDATE features SET display_name = 'A name' WHERE owner_tenant_id IS NULL").await;
    Ok(())
}

#[laravel::test]
async fn a_new_feature_is_renamed_without_changing_its_identity(app: Application) -> laravel::Result<()> {
    let _disk = storage::fake("s3")?;
    let w = world(&app).await;
    let (b, _) = blank(&app, &w, "tenant-a", "Loaner tools").await;
    let (other, _) = blank(&app, &w, "tenant-a", "Loaner tools").await;
    // Two new features with the same name are two features, each with its own slug.
    assert_ne!(b.feature, other.feature);

    let rename = async |slug: &str, name: &str| {
        let token = session(&app, &w.broker, "tenant-a").await;
        app.post(format!("/api/v1/studio/features/{slug}/name"))
            .token(&token)
            .json(json!({ "name": name }))
            .await
    };
    rename(&b.feature, "Tool loans")
        .await
        .assert_ok()
        .assert_json(json!({ "feature": b.feature, "name": "Tool loans" }));
    let listed = features(&app, &w, "tenant-a").await;
    assert_eq!(find(&listed, &b.feature).unwrap()["name"], "Tool loans");
    rename(&b.feature, "")
        .await
        .assert_status(409)
        .assert_json(json!({ "code": "invalid_name" }));
    rename(&b.feature, &"x".repeat(81))
        .await
        .assert_status(409)
        .assert_json(json!({ "code": "invalid_name" }));
    // A provider feature has no name to change.
    rename(support::FEATURE, "Mine").await.assert_not_found();

    // A start is one or the other: a feature to refine, or something new (named or not).
    start(&app, &w, "tenant-a", json!({ "feature": b.feature, "start": "blank" }))
        .await
        .assert_status(409)
        .assert_json(json!({ "code": "invalid_start" }));
    start(
        &app,
        &w,
        "tenant-a",
        json!({ "feature": support::FEATURE, "name": "x" }),
    )
    .await
    .assert_status(409)
    .assert_json(json!({ "code": "invalid_start" }));
    let unnamed = start(&app, &w, "tenant-a", json!({ "start": "blank" })).await;
    unnamed.assert_created();
    assert_eq!(unnamed.json()["name"], "New feature");
    start(&app, &w, "tenant-a", json!({ "start": "blank", "name": "\u{7}" }))
        .await
        .assert_status(409)
        .assert_json(json!({ "code": "invalid_name" }));
    // A tenant's feature that was never published continues from nothing in a new conversation.
    let again = start(&app, &w, "tenant-a", json!({ "feature": b.feature })).await;
    again.assert_created();
    assert_eq!(again.json()["start"], "blank");
    assert_eq!(again.json()["name"], "Tool loans");
    Ok(())
}
