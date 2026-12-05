//! Provider evidence (ADR-0026): provider suites, the evidence a build records by running them on
//! its artifact, and the approval gate that refuses a guard-bearing artifact without passing,
//! current evidence of exactly that artifact.

#![allow(clippy::unwrap_used)]

mod support;

use laravel::storage;
use laravel::str::Uuid;
use laravel::testing::TestResponse;
use laravel::testing::prelude::*;
use serde_json::Value;
use support::studio::{broker, offer, session};
use support::*;

/// Pushes, builds as the worker (each leased suite case's outcome from `outcome`) and returns
/// `(build run, artifact digest)`, without pushing a suite first.
async fn build_with(
    app: &Application,
    fx: &Fixture,
    contract: &str,
    version: &str,
    outcome: impl Fn(&str) -> &'static str,
) -> (Uuid, String) {
    let (revision, source) = push_draft(app, fx, version).await;
    let run = queue_build(app, fx, revision).await;
    let lease = lease(app, fx).await;
    let token = lease["leaseToken"].as_str().unwrap().to_owned();
    let built = Built::new(version, "succeeded").with_evidence(&lease, outcome);
    built.upload(app, fx, run, &token).await;
    let descriptor = built.descriptor(fx, version, run, &source, contract);
    let artifact = digest(&canonical(&descriptor));
    complete(
        app,
        fx,
        run,
        json!({ "leaseToken": token, "outcome": "succeeded", "descriptor": descriptor, "report": built.report_ref() }),
    )
    .await
    .assert_no_content();
    (run, artifact)
}

async fn try_approve(app: &Application, fx: &Fixture, run: Uuid, body: Value) -> TestResponse {
    app.post(format!("/api/v1/builds/{run}/approve"))
        .token(&fx.publisher_token)
        .json(body)
        .await
}

async fn evidence(app: &Application, fx: &Fixture, run: Uuid) -> Value {
    let response = app
        .get(format!("/api/v1/builds/{run}/evidence"))
        .token(&fx.viewer_token)
        .await;
    response.assert_ok();
    response.json()
}

fn refusal(response: &TestResponse, code: &str) -> String {
    response.assert_status(409).assert_json(json!({ "code": code }));
    response.json()["message"].as_str().unwrap().to_owned()
}

/// The provider suite with `extra` appended as another case (a new revision).
fn suite_with(extra: &str) -> Value {
    let mut suite = provider_suite();
    let mut case = suite["guards"][0].clone();
    case["name"] = json!(extra);
    suite["guards"].as_array_mut().unwrap().push(case);
    suite
}

#[laravel::test]
async fn publishers_push_suites_as_append_only_revisions(app: Application) -> laravel::Result<()> {
    let _disk = storage::fake("s3")?;
    let fx = fixture().await;

    app.post(fx.feature_url("/suites"))
        .token(&fx.engineer_token)
        .json(provider_suite())
        .await
        .assert_forbidden();
    let first = app
        .post(fx.feature_url("/suites"))
        .token(&fx.publisher_token)
        .json(provider_suite())
        .await;
    first
        .assert_created()
        .assert_json(json!({ "hook": "job.beforeComplete", "revision": 1, "cases": 2, "feature": FEATURE }));
    assert_eq!(first.json()["digest"], json!(digest(&canonical(&provider_suite()))));
    // The same document again is the same revision.
    app.post(fx.feature_url("/suites"))
        .token(&fx.publisher_token)
        .json(provider_suite())
        .await
        .assert_ok()
        .assert_json(json!({ "revision": 1 }));
    push_suite(&app, &fx, &suite_with("a third case")).await;
    let listed = app.get(fx.feature_url("/suites")).token(&fx.viewer_token).await;
    listed.assert_ok();
    assert_eq!(listed.json()["suites"].as_array().unwrap().len(), 1);
    assert_eq!(listed.json()["suites"][0]["revision"], 2);

    for (bad, why) in [
        (json!({ "protocol": 1, "guards": [] }), "1 to 100 cases"),
        (
            json!({ "protocol": 1, "guards": [provider_suite()["guards"][0], provider_suite()["guards"][0]] }),
            "duplicate case name",
        ),
        (
            json!({ "protocol": 1, "guards": provider_suite()["guards"], "ui": [{ "name": "u" }] }),
            "guard cases only",
        ),
    ] {
        let response = app
            .post(fx.feature_url("/suites"))
            .token(&fx.publisher_token)
            .json(bad)
            .await;
        response.assert_status(422);
        assert!(response.text().contains(why), "{why}: {}", response.text());
    }
    app.assert_database_has("audit_events", json!({ "action": "guard_suite.pushed" }))
        .await;
    Ok(())
}

#[laravel::test]
async fn approval_needs_passing_current_evidence_of_exactly_this_artifact(app: Application) -> laravel::Result<()> {
    let _disk = storage::fake("s3")?;
    let fx = fixture().await;
    let contract = activate_contract(&app, &fx).await;

    // Missing: no suite covers the hook yet, so the build ran none.
    let (bare_run, bare) = build_with(&app, &fx, &contract, "1.0.0", |_| "passed").await;
    let missing = try_approve(&app, &fx, bare_run, json!({ "artifactDigest": bare })).await;
    assert!(refusal(&missing, "evidence_missing").contains("No provider suite covers job.beforeComplete"));
    push_suite(&app, &fx, &provider_suite()).await;
    let unrun = try_approve(&app, &fx, bare_run, json!({ "artifactDigest": bare })).await;
    assert!(refusal(&unrun, "evidence_missing").contains("has no provider evidence for job.beforeComplete"));

    // Failed: one case failed on the artifact.
    let (failed_run, failed) = build_with(&app, &fx, &contract, "1.1.0", |name| {
        if name == "above the threshold" {
            "failed"
        } else {
            "passed"
        }
    })
    .await;
    let shown = evidence(&app, &fx, failed_run).await;
    assert_eq!(shown["evidence"][0]["outcome"], "failed");
    assert_eq!(shown["evidence"][0]["failures"], json!(["above the threshold"]));
    assert_eq!(shown["approval"]["state"], "failed");
    let failing = try_approve(&app, &fx, failed_run, json!({ "artifactDigest": failed })).await;
    let message = refusal(&failing, "evidence_failed");
    assert!(
        message.contains("1 of 2 cases passed. Failed: above the threshold."),
        "{message}"
    );

    // Passing evidence of revision 1; then the provider pushes revision 2: stale.
    let (stale_run, stale) = build_with(&app, &fx, &contract, "1.3.0", |_| "passed").await;
    let recorded = evidence(&app, &fx, stale_run).await;
    let stale_evidence = recorded["evidence"][0]["digest"].as_str().unwrap().to_owned();
    assert_eq!(recorded["evidence"][0]["suite"]["revision"], 1);
    assert_eq!(recorded["approval"]["state"], "passed");
    push_suite(&app, &fx, &suite_with("a third case")).await;
    let outdated = try_approve(&app, &fx, stale_run, json!({ "artifactDigest": stale })).await;
    assert!(refusal(&outdated, "evidence_stale").contains("the current suite is revision 2"));

    // Passing evidence of revision 2 for a new build.
    let (good_run, good) = build_with(&app, &fx, &contract, "1.4.0", |_| "passed").await;
    let good_evidence = evidence(&app, &fx, good_run).await["evidence"][0]["digest"]
        .as_str()
        .unwrap()
        .to_owned();
    // Wrong artifact: quoting another artifact's evidence is refused.
    let wrong = try_approve(
        &app,
        &fx,
        good_run,
        json!({ "artifactDigest": good, "evidence": [stale_evidence] }),
    )
    .await;
    let message = refusal(&wrong, "evidence_wrong_artifact");
    assert!(
        message.contains(&format!("was recorded for artifact {stale}")),
        "{message}"
    );
    try_approve(
        &app,
        &fx,
        good_run,
        json!({ "artifactDigest": good, "evidence": [digest(b"no such evidence")] }),
    )
    .await
    .assert_status(409)
    .assert_json(json!({ "code": "evidence_missing" }));
    try_approve(
        &app,
        &fx,
        good_run,
        json!({ "artifactDigest": good, "evidence": [good_evidence] }),
    )
    .await
    .assert_ok();
    app.assert_database_has(
        "audit_events",
        json!({ "action": "artifact.approved", "subject_type": "artifact" }),
    )
    .await;

    // Grandfathered: an approved artifact is never re-evaluated, even with a newer suite.
    push_suite(&app, &fx, &suite_with("a fourth case")).await;
    approve(&app, &fx, good_run, &good).await;
    assert_eq!(evidence(&app, &fx, good_run).await["approval"]["state"], "approved");
    Ok(())
}

/// Requests a build of `revision`; the run the control plane answers with (new or reused).
async fn request_build(app: &Application, fx: &Fixture, revision: i64) -> Uuid {
    let response = app
        .post(fx.feature_url(&format!("/drafts/{revision}/builds")))
        .token(&fx.engineer_token)
        .json(json!({ "environment": fx.environment.name }))
        .await;
    assert!(matches!(response.status().as_u16(), 200 | 201), "{}", response.text());
    response.json()["buildRunId"].as_str().unwrap().parse().unwrap()
}

#[laravel::test]
async fn a_new_suite_revision_builds_the_same_source_again(app: Application) -> laravel::Result<()> {
    let _disk = storage::fake("s3")?;
    let fx = fixture().await;
    let contract = activate_contract(&app, &fx).await;
    let (revision, source) = push_draft(&app, &fx, "1.0.0").await;
    let first = queue_build(&app, &fx, revision).await;
    let lease = lease(&app, &fx).await;
    let token = lease["leaseToken"].as_str().unwrap().to_owned();
    let built = Built::new("1.0.0", "succeeded").passing(&lease);
    built.upload(&app, &fx, first, &token).await;
    let descriptor = built.descriptor(&fx, "1.0.0", first, &source, &contract);
    complete(
        &app,
        &fx,
        first,
        json!({ "leaseToken": token, "outcome": "succeeded", "descriptor": descriptor, "report": built.report_ref() }),
    )
    .await
    .assert_no_content();

    // No suite then and none now: the succeeded build is reused.
    assert_eq!(request_build(&app, &fx, revision).await, first);
    // A suite now exists that the build never ran: the same source is built again.
    push_suite(&app, &fx, &provider_suite()).await;
    let second = request_build(&app, &fx, revision).await;
    assert_ne!(second, first);
    // While that build is queued, asking again returns it.
    assert_eq!(request_build(&app, &fx, revision).await, second);
    Ok(())
}

#[laravel::test]
async fn a_report_that_skips_a_suite_case_is_failed_evidence(app: Application) -> laravel::Result<()> {
    let _disk = storage::fake("s3")?;
    let fx = fixture().await;
    let contract = activate_contract(&app, &fx).await;
    push_suite(&app, &fx, &provider_suite()).await;
    let (revision, source) = push_draft(&app, &fx, "1.0.0").await;
    let run = queue_build(&app, &fx, revision).await;
    let mut lease = lease(&app, &fx).await;
    let token = lease["leaseToken"].as_str().unwrap().to_owned();
    // The worker reports only the first case.
    lease["suites"][0]["fixtures"]["guards"]
        .as_array_mut()
        .unwrap()
        .truncate(1);
    let built = Built::new("1.0.0", "succeeded").passing(&lease);
    built.upload(&app, &fx, run, &token).await;
    let descriptor = built.descriptor(&fx, "1.0.0", run, &source, &contract);
    complete(
        &app,
        &fx,
        run,
        json!({ "leaseToken": token, "outcome": "succeeded", "descriptor": descriptor, "report": built.report_ref() }),
    )
    .await
    .assert_no_content();
    let shown = evidence(&app, &fx, run).await;
    assert_eq!(shown["evidence"][0]["outcome"], "failed");
    assert_eq!(
        shown["evidence"][0]["failures"],
        json!(["above the threshold (not run)"])
    );
    Ok(())
}

#[laravel::test]
async fn studio_explains_missing_evidence_and_publication_approval_refuses_it(app: Application) -> laravel::Result<()> {
    let _disk = storage::fake("s3")?;
    let fx = fixture().await;
    let broker = broker(&fx, &["tenant-a"]).await;
    let contract = activate_contract(&app, &fx).await;
    let (run, artifact) = build_with(&app, &fx, &contract, "1.0.0", |_| "passed").await;
    let offer = offer(&app, &fx, run, &artifact).await;

    let token = session(&app, &broker, "tenant-a").await;
    let preview = app
        .get(format!("/api/v1/studio/offers/{offer}/preview"))
        .token(&token)
        .await;
    preview.assert_ok();
    let binding = preview.json()["binding"]["digest"].as_str().unwrap().to_owned();
    let token = session(&app, &broker, "tenant-a").await;
    let asked = app
        .post(format!("/api/v1/studio/offers/{offer}/publication"))
        .token(&token)
        .json(json!({ "bindingDigest": binding }))
        .await;
    asked.assert_created();
    let view = asked.json();
    assert_eq!(view["state"], "awaiting_approval");
    assert_eq!(view["evidence"]["state"], "missing");
    assert!(view["nextStep"].as_str().unwrap().contains("runs its own tests"));
    let id = view["id"].as_str().unwrap().to_owned();

    let listed = app
        .get(fx.env_url("/publication-requests"))
        .token(&fx.publisher_token)
        .await;
    listed.assert_ok();
    assert_eq!(listed.json()["requests"][0]["evidence"]["code"], "evidence_missing");

    let refused = app
        .post(fx.env_url(&format!("/publication-requests/{id}/approve")))
        .token(&fx.publisher_token)
        .json(json!({ "artifactDigest": artifact, "bindingDigest": binding }))
        .await;
    assert!(refusal(&refused, "evidence_missing").contains("No provider suite covers job.beforeComplete"));
    // Nothing was installed, and the request still waits.
    assert_eq!(app::models::Installation::query().count().await?, 0);
    let token = session(&app, &broker, "tenant-a").await;
    app.get(format!("/api/v1/studio/publications/{id}"))
        .token(&token)
        .await
        .assert_ok()
        .assert_json(json!({ "state": "awaiting_approval" }));
    Ok(())
}
