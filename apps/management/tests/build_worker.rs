//! The build-worker protocol: leases, heartbeats, expiry and retry, blob uploads, and the
//! checks that turn a completion into an artifact exactly once.

mod support;

use app::models::{Artifact, BuildRun, BuildStatus};
use laravel::storage;
use laravel::str::Uuid;
use laravel::testing::prelude::*;
use serde_json::Value;
use support::*;

type Edit = Box<dyn Fn(&mut Value)>;

struct Leased {
    run: Uuid,
    token: String,
    source: String,
    contract: String,
}

async fn leased(app: &Application, fx: &Fixture) -> Leased {
    let contract = activate_contract(app, fx).await;
    let (revision, source) = push_draft(app, fx, "1.1.0").await;
    let run = queue_build(app, fx, revision).await;
    let lease = lease(app, fx).await;
    Leased {
        run,
        token: lease["leaseToken"].as_str().unwrap_or_default().to_owned(),
        source,
        contract,
    }
}

fn completion(fx: &Fixture, leased: &Leased, built: &Built, edit: impl FnOnce(&mut Value)) -> Value {
    let mut descriptor = built.descriptor(fx, "1.1.0", leased.run, &leased.source, &leased.contract);
    edit(&mut descriptor);
    json!({ "leaseToken": leased.token, "outcome": "succeeded", "descriptor": descriptor, "report": built.report_ref() })
}

#[laravel::test]
async fn an_empty_queue_leases_nothing(app: Application) -> laravel::Result<()> {
    let fx = fixture().await;

    app.post("/api/v1/build-worker/lease")
        .token(&fx.worker_token)
        .json(json!({ "workerId": "worker-1" }))
        .await
        .assert_no_content();

    Ok(())
}

#[laravel::test]
async fn a_lease_carries_the_exact_inputs(app: Application) -> laravel::Result<()> {
    let _disk = storage::fake("s3")?;
    let fx = fixture().await;
    let contract = activate_contract(&app, &fx).await;
    let (revision, source) = push_draft(&app, &fx, "1.1.0").await;
    let run = queue_build(&app, &fx, revision).await;

    let lease = lease(&app, &fx).await;
    assert_eq!(lease["buildRunId"], json!(run.to_string()));
    assert_eq!(lease["attempt"], 1);
    assert_eq!(lease["app"], "fieldservice");
    assert_eq!(lease["feature"], FEATURE);
    assert_eq!(digest(&canonical(&lease["source"])), source);
    assert_eq!(digest(&canonical(&lease["contract"])), contract);

    let stored = BuildRun::find(run).await?.or_abort(500)?;
    assert_eq!(stored.status, BuildStatus::Leased);
    assert_ne!(
        stored.lease_token_hash.as_deref(),
        lease["leaseToken"].as_str(),
        "only the hash is stored"
    );
    app.get(format!("/api/v1/builds/{run}"))
        .token(&fx.engineer_token)
        .await
        .assert_json(json!({ "state": "leased" }));

    Ok(())
}

#[laravel::test]
async fn queuing_the_same_draft_again_returns_the_same_build(app: Application) -> laravel::Result<()> {
    let _disk = storage::fake("s3")?;
    let fx = fixture().await;
    let (revision, _) = push_draft(&app, &fx, "1.1.0").await;
    let url = fx.feature_url(&format!("/drafts/{revision}/builds"));

    app.post(&url)
        .token(&fx.engineer_token)
        .json(json!({ "environment": "development" }))
        .await
        .assert_status(409);
    activate_contract(&app, &fx).await;
    let first = queue_build(&app, &fx, revision).await;
    let second = queue_build(&app, &fx, revision).await;
    assert_eq!(first, second);

    app.post(&url)
        .token(&fx.engineer_token)
        .json(json!({ "environment": "staging" }))
        .await
        .assert_unprocessable();
    app.post(fx.feature_url("/drafts/9/builds"))
        .token(&fx.engineer_token)
        .json(json!({ "environment": "development" }))
        .await
        .assert_not_found();

    Ok(())
}

#[laravel::test]
async fn heartbeats_extend_only_a_live_lease(app: Application) -> laravel::Result<()> {
    let _disk = storage::fake("s3")?;
    let fx = fixture().await;
    let leased = leased(&app, &fx).await;
    let url = format!("/api/v1/build-worker/builds/{}/heartbeat", leased.run);

    app.travel(4.minutes());
    let beat = app
        .post(&url)
        .token(&fx.worker_token)
        .json(json!({ "leaseToken": leased.token }))
        .await;
    beat.assert_ok()
        .assert_json_path_where("leaseExpiresAt", |at: String| !at.is_empty());
    assert_eq!(
        BuildRun::find(leased.run).await?.or_abort(500)?.status,
        BuildStatus::Running
    );

    app.travel(4.minutes());
    app.post(&url)
        .token(&fx.worker_token)
        .json(json!({ "leaseToken": leased.token }))
        .await
        .assert_ok();
    app.post(&url)
        .token(&fx.worker_token)
        .json(json!({ "leaseToken": "wrong-but-well-formed-token" }))
        .await
        .assert_status(409);

    app.travel(6.minutes());
    app.post(&url)
        .token(&fx.worker_token)
        .json(json!({ "leaseToken": leased.token }))
        .await
        .assert_status(409);

    Ok(())
}

#[laravel::test]
async fn a_lost_lease_is_requeued_then_expired_after_the_last_attempt(app: Application) -> laravel::Result<()> {
    let _disk = storage::fake("s3")?;
    let fx = fixture().await;
    let first = leased(&app, &fx).await;

    app.travel(6.minutes());
    let second = lease(&app, &fx).await;
    assert_eq!(second["buildRunId"], json!(first.run.to_string()));
    assert_eq!(second["attempt"], 2);
    app.post(format!("/api/v1/build-worker/builds/{}/heartbeat", first.run))
        .token(&fx.worker_token)
        .json(json!({ "leaseToken": first.token }))
        .await
        .assert_status(409);

    app.travel(12.minutes());
    assert_eq!(lease(&app, &fx).await["attempt"], 3);
    app.travel(18.minutes());
    app.post("/api/v1/build-worker/lease")
        .token(&fx.worker_token)
        .json(json!({ "workerId": "worker-1" }))
        .await
        .assert_no_content();

    let run = BuildRun::find(first.run).await?.or_abort(500)?;
    assert_eq!((run.status, run.attempts), (BuildStatus::Expired, 3));
    app.assert_database_has(
        "audit_events",
        json!({ "action": "build.requeued", "subject_id": first.run.to_string() }),
    )
    .await;
    app.assert_database_has(
        "audit_events",
        json!({ "action": "build.expired", "subject_id": first.run.to_string() }),
    )
    .await;

    Ok(())
}

#[laravel::test]
async fn uploads_are_checked_against_their_digest_and_lease(app: Application) -> laravel::Result<()> {
    let _disk = storage::fake("s3")?;
    let fx = fixture().await;
    let leased = leased(&app, &fx).await;
    let url = format!(
        "/api/v1/build-worker/builds/{}/blobs/{}",
        leased.run,
        digest(b"expected")
    );

    app.put(&url)
        .token(&fx.worker_token)
        .header("x-adaptive-lease-token", &leased.token)
        .body(b"something else".to_vec())
        .await
        .assert_unprocessable();
    app.put(&url)
        .token(&fx.worker_token)
        .body(b"expected".to_vec())
        .await
        .assert_status(409);
    app.put(format!("/api/v1/build-worker/builds/{}/blobs/sha256:nope", leased.run))
        .token(&fx.worker_token)
        .header("x-adaptive-lease-token", &leased.token)
        .body(b"expected".to_vec())
        .await
        .assert_unprocessable();
    upload(&app, &fx, leased.run, &leased.token, b"expected")
        .await
        .assert_no_content();
    upload(&app, &fx, leased.run, &leased.token, b"expected")
        .await
        .assert_no_content();

    app.assert_database_count("build_run_blobs", 1).await;

    // P3X-6: the quota counts the stored blob once; the refused write gave its share back.
    let run = BuildRun::find_or_fail(leased.run).await?;
    assert_eq!((run.upload_count, run.upload_bytes), (1, 8));

    Ok(())
}

#[laravel::test]
async fn completions_must_match_the_leased_build(app: Application) -> laravel::Result<()> {
    let _disk = storage::fake("s3")?;
    let fx = fixture().await;
    let leased = leased(&app, &fx).await;
    let built = Built::new("1.1.0", "succeeded");
    built.upload(&app, &fx, leased.run, &leased.token).await;

    let other_source = digest(b"other");
    let cases: Vec<Edit> = vec![
        Box::new(move |d| d["source"]["digest"] = json!(other_source)),
        Box::new(|d| d["contract"]["digest"] = json!(digest(b"other contract"))),
        Box::new(|d| d["app"] = json!("billing")),
        Box::new(|d| d["feature"] = json!("another")),
        Box::new(|d| d["build"]["buildRunId"] = json!(Uuid::nil().to_string())),
        Box::new(|d| d["version"] = json!("9.9.9")),
        Box::new(|d| d["files"]["manifest.json"]["size"] = json!(1)),
        Box::new(|d| d["files"]["extra.wasm"] = json!({ "digest": digest(b"never uploaded"), "size": 14 })),
        Box::new(|d| d["files"]["../escape.wasm"] = d["files"]["storage.json"].clone()),
        Box::new(|d| d["unexpected"] = json!(true)),
        Box::new(|d| d["manifest"]["path"] = json!("storage.json")),
        Box::new(|d| {
            d["files"]
                .as_object_mut()
                .map(|files| files.remove("hooks/before-complete.wasm"));
        }),
    ];
    for edit in cases {
        complete(&app, &fx, leased.run, completion(&fx, &leased, &built, |d| edit(d)))
            .await
            .assert_unprocessable();
    }

    let mut no_descriptor = completion(&fx, &leased, &built, |_| {});
    no_descriptor["descriptor"] = Value::Null;
    complete(&app, &fx, leased.run, no_descriptor)
        .await
        .assert_unprocessable();
    let mut unknown_report = completion(&fx, &leased, &built, |_| {});
    unknown_report["report"] = json!({ "digest": digest(b"x"), "size": 1 });
    complete(&app, &fx, leased.run, unknown_report)
        .await
        .assert_unprocessable();
    let mut wrong_token = completion(&fx, &leased, &built, |_| {});
    wrong_token["leaseToken"] = json!("stolenstolenstolenstolen");
    complete(&app, &fx, leased.run, wrong_token).await.assert_status(409);

    assert_eq!(Artifact::query().count().await?, 0);
    assert_eq!(
        BuildRun::find(leased.run).await?.or_abort(500)?.status,
        BuildStatus::Running
    );

    Ok(())
}

#[laravel::test]
async fn a_repeated_completion_publishes_once(app: Application) -> laravel::Result<()> {
    let _disk = storage::fake("s3")?;
    let fx = fixture().await;
    let leased = leased(&app, &fx).await;
    let built = Built::new("1.1.0", "succeeded");
    built.upload(&app, &fx, leased.run, &leased.token).await;
    let body = completion(&fx, &leased, &built, |_| {});

    complete(&app, &fx, leased.run, body.clone()).await.assert_no_content();
    complete(&app, &fx, leased.run, body).await.assert_no_content();
    let failed = json!({ "leaseToken": leased.token, "outcome": "failed", "report": built.report_ref() });
    complete(&app, &fx, leased.run, failed).await.assert_status(409);

    assert_eq!(Artifact::query().count().await?, 1);
    let artifact = Artifact::query().first().await?.or_abort(500)?;
    assert!(!artifact.is_approved());
    assert_eq!(artifact.collections.as_slice(), ["inspections"]);
    app.get(format!("/api/v1/builds/{}", leased.run))
        .token(&fx.engineer_token)
        .await
        .assert_json(
            json!({ "state": "succeeded", "artifactDigest": artifact.digest, "report": { "outcome": "succeeded" } }),
        );
    app.assert_database_count("artifact_files", 5).await;

    Ok(())
}

#[laravel::test]
async fn a_failed_build_keeps_its_report(app: Application) -> laravel::Result<()> {
    let _disk = storage::fake("s3")?;
    let fx = fixture().await;
    let leased = leased(&app, &fx).await;
    let built = Built::new("1.1.0", "failed");
    upload(&app, &fx, leased.run, &leased.token, &built.report)
        .await
        .assert_no_content();

    let mismatched =
        json!({ "leaseToken": leased.token, "outcome": "succeeded", "descriptor": {}, "report": built.report_ref() });
    complete(&app, &fx, leased.run, mismatched).await.assert_unprocessable();
    let failed = json!({ "leaseToken": leased.token, "outcome": "failed", "report": built.report_ref() });
    complete(&app, &fx, leased.run, failed.clone())
        .await
        .assert_no_content();
    complete(&app, &fx, leased.run, failed).await.assert_no_content();

    app.get(format!("/api/v1/builds/{}", leased.run))
        .token(&fx.viewer_token)
        .await
        .assert_json(json!({ "state": "failed", "report": { "outcome": "failed" } }))
        .assert_json_missing_path("artifactDigest");
    assert_eq!(Artifact::query().count().await?, 0);

    Ok(())
}
