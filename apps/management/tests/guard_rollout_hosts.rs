//! A host reports its own guard rollouts (ADR-0021 amendment, E7-d): its environment's Studio
//! broker with `guard-rollouts:report` may POST `…/guard-rollouts` for that environment only,
//! with a report id that makes a replay record nothing new. Operators keep reporting by hand.
#![allow(clippy::unwrap_used)]

mod support;

use app::actions::access::{Member, Trace};
use app::actions::credentials;
use app::models::{AuditEvent, Environment, ExternalTenant, GuardRollout};
use laravel::model::create;
use laravel::testing::prelude::*;
use serde_json::Value;
use support::*;

const ARTIFACT: &str = "sha256:1111111111111111111111111111111111111111111111111111111111111111";

fn report(state: &str, report_id: Option<&str>) -> Value {
    let mut body = json!({
        "tenant": "tenant-a",
        "hook": "job.beforeComplete",
        "state": state,
        "generation": 7,
        "guards": [{ "feature": FEATURE, "artifact": ARTIFACT }],
    });
    if let Some(id) = report_id {
        body["reportId"] = json!(id);
    }
    body
}

async fn broker(fx: &Fixture, environment: &Environment, guard_reports: bool) -> String {
    let owner = Member::of(&fx.owner, fx.organization.id).await.unwrap();
    credentials::issue_host_broker(&owner, &Trace::new(), environment, "host", guard_reports)
        .await
        .unwrap()
        .token
}

#[laravel::test]
async fn the_hosts_broker_reports_its_own_rollouts_once(app: Application) -> laravel::Result<()> {
    let fx = fixture().await;
    let host = broker(&fx, &fx.environment, true).await;
    let url = fx.env_url("/guard-rollouts");

    // A Studio-only broker, the runtime and the build worker cannot report.
    for token in [
        &broker(&fx, &fx.environment, false).await,
        &fx.runtime_token,
        &fx.worker_token,
    ] {
        app.post(&url)
            .token(token)
            .json(report("staging", Some("event-0000000000000001")))
            .await
            .assert_forbidden();
    }
    app.post(&url)
        .token(&host)
        .json(report("staging", None))
        .await
        .assert_unprocessable();
    app.post(&url)
        .token(&host)
        .json(report("staging", Some("short")))
        .await
        .assert_unprocessable();

    let created = app
        .post(&url)
        .token(&host)
        .json(report("staging", Some("event-0000000000000001")))
        .await;
    created.assert_created().assert_json(json!({
        "tenant": "tenant-a",
        "state": "staging",
        "generation": 7,
        "reportId": "event-0000000000000001",
        "reportedBy": "host",
    }));
    let id = created.json()["id"].clone();
    // The same request again (a retry or a replay) records nothing new.
    app.post(&url)
        .token(&host)
        .json(report("staging", Some("event-0000000000000001")))
        .await
        .assert_ok()
        .assert_json(json!({ "id": id, "state": "staging" }));
    // The same id for another report is refused.
    app.post(&url)
        .token(&host)
        .json(report("open", Some("event-0000000000000001")))
        .await
        .assert_status(409);
    app.post(&url)
        .token(&host)
        .json(report("open", Some("event-0000000000000002")))
        .await
        .assert_created()
        .assert_json(json!({ "state": "open" }));
    // An operator's report still works, and still names the user.
    app.post(&url)
        .token(&fx.publisher_token)
        .json(report("suspended", None))
        .await
        .assert_created()
        .assert_json(json!({ "state": "suspended", "reportedBy": "operator" }));

    let rows = GuardRollout::query().order_by(GuardRollout::id.asc()).get().await?;
    assert_eq!(rows.len(), 3);
    assert_eq!((rows[0].reported_by, rows[0].credential_id.is_some()), (None, true));
    assert_eq!(
        (rows[2].reported_by, rows[2].credential_id),
        (Some(fx.publisher.id), None)
    );
    let audited = AuditEvent::query()
        .filter(AuditEvent::action.eq("guard_rollout.reported"))
        .get()
        .await?;
    assert_eq!(audited.len(), 3);
    assert_eq!(
        audited.iter().filter(|event| event.actor_type == "credential").count(),
        2
    );

    Ok(())
}

#[laravel::test]
async fn a_hosts_broker_reports_only_for_its_own_environment(app: Application) -> laravel::Result<()> {
    let fx = fixture().await;
    let other = fixture_named("globex", "globex-app").await;
    let staging = create!(Environment {
        application_id: fx.application.id,
        name: "staging",
        lease_seconds: 3_600_i64,
        is_test: true,
    })
    .await?;
    create!(ExternalTenant {
        environment_id: staging.id,
        external_id: "tenant-a",
    })
    .await?;
    let host = broker(&fx, &fx.environment, true).await;

    app.post(format!(
        "/api/v1/apps/{}/environments/staging/guard-rollouts",
        fx.application.slug
    ))
    .token(&host)
    .json(report("open", Some("event-0000000000000001")))
    .await
    .assert_not_found()
    .assert_json(json!({ "resource": "environment" }));
    app.post(other.env_url("/guard-rollouts"))
        .token(&host)
        .json(report("open", Some("event-0000000000000001")))
        .await
        .assert_not_found()
        .assert_json(json!({ "resource": "app" }));
    // A tenant not mapped in the broker's environment is unknown.
    app.post(fx.env_url("/guard-rollouts"))
        .token(&host)
        .json(json!({
            "tenant": "unmapped",
            "hook": "job.beforeComplete",
            "state": "open",
            "generation": 1,
            "reportId": "event-0000000000000003",
        }))
        .await
        .assert_not_found();
    assert_eq!(GuardRollout::query().count().await?, 0);

    // A revoked broker is unauthenticated.
    let owner = Member::of(&fx.owner, fx.organization.id).await?;
    let issued = credentials::issue_host_broker(&owner, &Trace::new(), &fx.environment, "revoked", true).await?;
    credentials::revoke(&owner, &Trace::new(), issued.credential.id).await?;
    app.post(fx.env_url("/guard-rollouts"))
        .token(&issued.token)
        .json(report("open", Some("event-0000000000000004")))
        .await
        .assert_unauthorized();

    Ok(())
}
