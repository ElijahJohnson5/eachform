//! Templates in Studio (ADR-0033): a provider offer a tenant doesn't use yet is listed with what
//! it is and adds; using it publishes through the offer's publication path (decided by the
//! policy) and the feature then reads "from template"; an offer may carry the feature plan it was
//! built from, which a later conversation refines without the host listing plans.

#![allow(clippy::unwrap_used)]

mod support;

use laravel::storage;
use laravel::testing::prelude::*;
use serde_json::Value;
use support::blank::*;
use support::candidates::PLAN;
use support::policy::{declared_build, publish, use_preset};
use support::studio::fixtures;

fn template_feature(features: &[Value]) -> &Value {
    features
        .iter()
        .find(|feature| feature["feature"] == support::FEATURE)
        .unwrap()
}

#[laravel::test]
async fn a_template_is_listed_with_what_it_adds_and_used_through_the_publish_policy(
    app: Application,
) -> laravel::Result<()> {
    let _disk = storage::fake("s3")?;
    let w = world(&app).await;
    let listed = features(&app, &w, "tenant-a").await;
    let feature = template_feature(&listed);
    assert_eq!(feature["owner"], "provider");
    assert_eq!(feature["origin"], "provider");
    assert_eq!(feature["active"], Value::Null);
    let template = &feature["offers"][0]["template"];
    assert_eq!(template["slots"], json!(["job.details.sidebar"]), "{feature}");
    assert_eq!(template["collections"], json!(["inspections"]));
    assert_eq!(template["pages"], json!([]));

    // Under Review everything, using it waits for the provider.
    let (preview, asked) = publish(&app, &w.broker, "tenant-a", &w.template).await;
    assert_eq!(preview["decision"]["outcome"], "review");
    asked
        .assert_created()
        .assert_json(json!({ "state": "awaiting_approval" }));
    let id = asked.json()["id"].as_str().unwrap().to_owned();
    app.post(w.fx.env_url(&format!("/reviews/{id}/approve")))
        .token(&w.fx.publisher_token)
        .await
        .assert_ok();

    // Once used, it is the tenant's installation of the template, no longer offered as one.
    let listed = features(&app, &w, "tenant-a").await;
    let feature = template_feature(&listed);
    assert_eq!(feature["origin"], "template");
    assert_eq!(feature["active"]["artifactDigest"], json!(w.template_artifact));
    assert_eq!(feature["offers"][0]["template"], Value::Null);
    // Tenant B still sees it as a template.
    let other = features(&app, &w, "tenant-b").await;
    assert!(template_feature(&other)["offers"][0]["template"].is_object());
    Ok(())
}

#[laravel::test]
async fn an_offer_carries_its_checked_plan_to_the_conversations_that_refine_it(
    app: Application,
) -> laravel::Result<()> {
    let _disk = storage::fake("s3")?;
    let w = world(&app).await;
    use_preset(&app, &w.fx, "open").await;
    let (run, artifact) = declared_build(&app, &w.fx, &w.contract, "1.1.0").await;
    let mut plan: Value = serde_json::from_str(PLAN).unwrap();
    plan["feature"]["version"] = json!("1.1.0");
    plan["pins"] = json!({ "catalog": w.catalog, "contract": w.contract });
    let offer = |plan: Value, catalog: Option<&str>| {
        let body = json!({
            "buildId": run,
            "artifactDigest": artifact,
            "fixtures": fixtures(),
            "catalogDigest": catalog,
            "plan": plan,
        });
        app.post(w.fx.env_url("/studio-offers"))
            .token(&w.fx.engineer_token)
            .json(body)
    };

    // A plan of another version, pinned elsewhere, without a catalog, or not a plan: refused.
    let mut other_version = plan.clone();
    other_version["feature"]["version"] = json!("1.0.0");
    offer(other_version, Some(&w.catalog)).await.assert_unprocessable();
    let mut other_pins = plan.clone();
    other_pins["pins"]["contract"] = json!(format!("sha256:{}", "4".repeat(64)));
    offer(other_pins, Some(&w.catalog)).await.assert_unprocessable();
    offer(plan.clone(), None).await.assert_unprocessable();
    offer(json!({ "plan": 1 }), Some(&w.catalog))
        .await
        .assert_unprocessable();

    let offered = offer(plan.clone(), Some(&w.catalog)).await;
    offered.assert_created();
    let id = offered.json()["id"].as_str().unwrap().to_owned();
    // Its slot panel is a custom component, which a provider reviews even under Open.
    let asked = publish(&app, &w.broker, "tenant-a", &id).await.1;
    asked
        .assert_created()
        .assert_json(json!({ "state": "awaiting_approval" }));
    let request = asked.json()["id"].as_str().unwrap().to_owned();
    app.post(w.fx.env_url(&format!("/reviews/{request}/approve")))
        .token(&w.fx.publisher_token)
        .await
        .assert_ok();

    // A conversation on the installed template is handed the offered plan and its fixtures.
    let started = start(&app, &w, "tenant-a", json!({ "feature": support::FEATURE })).await;
    started.assert_created();
    let view = started.json();
    assert_eq!(view["base"]["origin"]["kind"], "provider", "{view}");
    assert_eq!(view["base"]["plan"], plan);
    assert_eq!(view["fixtures"]["records"], fixtures()["records"]);
    assert_eq!(view["owner"], "provider");
    assert_eq!(view["name"], Value::Null);
    Ok(())
}
