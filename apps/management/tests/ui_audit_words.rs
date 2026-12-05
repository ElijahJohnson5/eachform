//! What changed lately and the audit log read as sentences about tenants and features (E1-c3):
//! no action codes, actor kinds, request ids or generated reasons, and each line links to the
//! page that explains it.

mod support;

use app::models::ExternalTenant;
use laravel::model::update;
use laravel::storage;
use laravel::testing::prelude::*;
use serde_json::Value;
use support::policy::{declared_build, offer_with_catalog, publish, register_catalog, use_preset};
use support::studio::broker;
use support::*;

/// tenant-a (named Northwind Plumbing) on 1.0.0, then 1.1.0 published under the Open policy.
async fn published(app: &Application) -> laravel::Result<(Fixture, String)> {
    let fx = fixture().await;
    let broker = broker(&fx, &["tenant-a"]).await;
    let contract = activate_contract(app, &fx).await;
    let (run, base) = declared_build(app, &fx, &contract, "1.0.0").await;
    approve(app, &fx, run, &base).await;
    install(app, &fx, "tenant-a", &base).await.assert_ok();
    let catalog = register_catalog(app, &fx, &contract).await;
    use_preset(app, &fx, "open").await;
    let (run, candidate) = declared_build(app, &fx, &contract, "1.1.0").await;
    let offer = offer_with_catalog(app, &fx, run, &candidate, &catalog).await;
    let (_, response) = publish(app, &broker, "tenant-a", &offer).await;
    response.assert_created();
    let id = response.json()["id"]
        .as_str()
        .ok_or_else(|| laravel::Error::msg("no request id"))?
        .to_owned();
    let mut tenant = ExternalTenant::first_where(ExternalTenant::external_id.eq("tenant-a"))
        .await?
        .ok_or_else(|| laravel::Error::msg("no tenant"))?;
    update!(tenant {
        name: Some("Northwind Plumbing".to_owned())
    })
    .await?;
    Ok((fx, id))
}

fn sentences(lines: &[Value]) -> Vec<String> {
    lines
        .iter()
        .filter_map(|line| line["sentence"].as_str().map(str::to_owned))
        .collect()
}

/// Nothing a provider can't read: no ids, action codes or actor kinds (links may carry ids).
fn assert_readable(lines: &[Value], request: &str) {
    for line in lines {
        let text = format!("{} {}", line["sentence"], line["actor"]);
        for leak in [
            request,
            "Studio publication request",
            "by credential",
            "tenant actor",
            "policy:",
        ] {
            assert!(!text.contains(leak), "{leak} leaked into {text}");
        }
        assert!(line["reason"].is_null(), "only people's reasons are shown: {text}");
    }
}

#[laravel::test]
async fn what_changed_lately_names_tenants_features_and_who_decided(app: Application) -> laravel::Result<()> {
    let _disk = storage::fake("s3")?;
    let (fx, request) = published(&app).await?;

    let page = app.get("/dashboard").acting_as(&fx.viewer).await;
    let shown = page.assert_inertia();
    let activity = shown
        .prop("overview.0.activity")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    let said = sentences(&activity);
    let review = format!("/orgs/acme/apps/fieldservice/environments/development/reviews/{request}");

    let approved = activity.iter().find(|line| {
        line["sentence"]
            == "Northwind Plumbing’s request to publish Installation compliance 1.1.0 was approved by your publish policy"
    });
    assert!(approved.is_some(), "no approval line in {said:#?}");
    assert_eq!(
        approved.map(|line| line["link"].clone()),
        Some(json!({ "href": review, "label": "See the request" }))
    );
    assert!(
        said.iter()
            .any(|line| line == "Your publish policy moved Northwind Plumbing to Installation compliance 1.1.0"),
        "{said:#?}"
    );
    assert!(
        said.iter()
            .any(|line| line == "Northwind Plumbing asked to publish Installation compliance 1.1.0"),
        "{said:#?}"
    );
    assert_readable(&activity, &request);
    Ok(())
}

#[laravel::test]
async fn the_audit_log_phrases_each_event_and_keeps_the_record(app: Application) -> laravel::Result<()> {
    let _disk = storage::fake("s3")?;
    let (fx, request) = published(&app).await?;

    let page = app
        .get(format!("/orgs/{}/audit?action=installation.", fx.organization.slug))
        .acting_as(&fx.viewer)
        .await;
    let shown = page.assert_inertia();
    shown.has("events.data.0.action").has("events.data.0.trace_id");
    let lines: Vec<Value> = shown
        .prop("lines")
        .and_then(Value::as_object)
        .map(|lines| lines.values().cloned().collect())
        .unwrap_or_default();
    let said = sentences(&lines);
    assert!(
        said.iter().any(|line| line
            == &format!(
                "{} with the CLI installed Installation compliance 1.0.0 for Northwind Plumbing",
                fx.publisher.name
            )),
        "{said:#?}"
    );
    assert_readable(&lines, &request);
    Ok(())
}
