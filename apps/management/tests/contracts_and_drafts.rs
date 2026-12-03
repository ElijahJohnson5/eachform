//! Contract snapshots and feature drafts are immutable, validated and de-duplicated by digest.

mod support;

use app::models::{ContractSnapshot, Environment, FeatureDraft};
use base64::Engine as _;
use base64::engine::general_purpose::STANDARD;
use laravel::db;
use laravel::storage;
use laravel::testing::prelude::*;
use support::*;

#[laravel::test]
async fn registering_the_same_contract_twice_is_idempotent(app: Application) -> laravel::Result<()> {
    let _disk = storage::fake("s3")?;
    let fx = fixture().await;
    let bundle = contract_bundle(&fx);

    let first = app
        .post(fx.env_url("/contracts"))
        .token(&fx.engineer_token)
        .json(&bundle)
        .await;
    first.assert_created();
    let second = app
        .post(fx.env_url("/contracts"))
        .token(&fx.engineer_token)
        .json(&bundle)
        .await;
    second.assert_ok();

    assert_eq!(first.json(), second.json());
    assert_eq!(first.json()["digest"], json!(digest(&canonical(&bundle))));
    assert_eq!(ContractSnapshot::query().count().await?, 1);
    let environment = Environment::find(fx.environment.id).await?.or_abort(500)?;
    assert_eq!(environment.active_contract_id, None, "registration never activates");

    Ok(())
}

#[laravel::test]
async fn contracts_must_be_valid_and_name_their_environment(app: Application) -> laravel::Result<()> {
    let fx = fixture().await;
    let url = fx.env_url("/contracts");

    let mut wrong_app = contract_bundle(&fx);
    wrong_app["appId"] = json!("billing");
    app.post(&url)
        .token(&fx.engineer_token)
        .json(wrong_app)
        .await
        .assert_unprocessable();

    let mut wrong_environment = contract_bundle(&fx);
    wrong_environment["environment"] = json!("production");
    app.post(&url)
        .token(&fx.engineer_token)
        .json(wrong_environment)
        .await
        .assert_unprocessable();

    let mut extra = contract_bundle(&fx);
    extra["unexpected"] = json!(true);
    app.post(&url)
        .token(&fx.engineer_token)
        .json(extra)
        .await
        .assert_unprocessable();

    app.post(&url)
        .token(&fx.engineer_token)
        .header("content-type", "application/json")
        .body(r#"{"protocolVersion":1,"protocolVersion":1}"#)
        .await
        .assert_unprocessable();

    Ok(())
}

#[laravel::test]
async fn activating_an_unknown_digest_is_not_found(app: Application) -> laravel::Result<()> {
    let fx = fixture().await;
    let unknown = digest(b"nothing");

    app.post(fx.env_url(&format!("/contracts/{unknown}/activate")))
        .token(&fx.publisher_token)
        .await
        .assert_not_found();
    app.post(fx.env_url("/contracts/not-a-digest/activate"))
        .token(&fx.publisher_token)
        .await
        .assert_unprocessable();

    Ok(())
}

#[laravel::test]
async fn identical_source_returns_the_existing_revision(app: Application) -> laravel::Result<()> {
    let _disk = storage::fake("s3")?;
    let fx = fixture().await;

    let (first, digest_one) = push_draft(&app, &fx, "1.0.0").await;
    let repeat = app
        .post(fx.feature_url("/drafts"))
        .token(&fx.engineer_token)
        .json(source_bundle("1.0.0"))
        .await;
    repeat
        .assert_ok()
        .assert_json(json!({ "revision": first, "sourceDigest": digest_one }));
    let (second, digest_two) = push_draft(&app, &fx, "1.0.1").await;

    assert_eq!((first, second), (1, 2));
    assert_ne!(digest_one, digest_two);
    assert_eq!(digest_one, digest(&canonical(&source_bundle("1.0.0"))));
    assert_eq!(FeatureDraft::query().count().await?, 2);

    Ok(())
}

#[laravel::test]
async fn source_bundles_are_checked_before_storage(app: Application) -> laravel::Result<()> {
    let _disk = storage::fake("s3")?;
    let fx = fixture().await;
    let url = fx.feature_url("/drafts");
    let with_file = |path: &str, contents: &[u8]| {
        let mut bundle = source_bundle("1.0.0");
        bundle["files"][path] = json!(STANDARD.encode(contents));
        bundle
    };

    for path in [
        "../escape.ts",
        "/abs.json",
        "hooks/../x.ts",
        "a/b/c/d/e.json",
        "hooks/run.sh",
        ".env.json",
        "hooks\\x.ts",
    ] {
        app.post(&url)
            .token(&fx.engineer_token)
            .json(with_file(path, b"{}"))
            .await
            .assert_unprocessable();
    }
    app.post(&url)
        .token(&fx.engineer_token)
        .json(with_file("big.md", &vec![b'a'; 256 * 1024 + 1]))
        .await
        .assert_unprocessable(); // the protocol's per-file limit (stage semantic)
    app.post(&url)
        .token(&fx.engineer_token)
        .json(with_file("big.md", &vec![b'a'; 1536 * 1024]))
        .await
        .assert_status(413); // over the source-bundle document's size limit

    let mut other_feature = source_bundle("1.0.0");
    other_feature["feature"] = json!("another-feature");
    app.post(&url)
        .token(&fx.engineer_token)
        .json(other_feature)
        .await
        .assert_unprocessable();

    let mut bad_base64 = source_bundle("1.0.0");
    bad_base64["files"]["feature.json"] = json!("***");
    app.post(&url)
        .token(&fx.engineer_token)
        .json(bad_base64)
        .await
        .assert_unprocessable();

    app.post(fx.feature_url("/drafts").replace(FEATURE, "Not_A_Slug"))
        .token(&fx.engineer_token)
        .json(source_bundle("1.0.0"))
        .await
        .assert_not_found();

    assert_eq!(FeatureDraft::query().count().await?, 0);

    Ok(())
}

#[laravel::test]
async fn stored_history_cannot_be_edited(app: Application) -> laravel::Result<()> {
    let _disk = storage::fake("s3")?;
    let fx = fixture().await;
    activate_contract(&app, &fx).await;
    push_draft(&app, &fx, "1.0.0").await;

    macro_rules! assert_refused {
        ($sql:literal) => {{
            let result = db::transaction(async |_| db::query!($sql).statement().await).await;
            let error = result.err().or_abort(500)?;
            assert!(db::is_check_violation(&error), "{}: {error}", $sql);
        }};
    }

    assert_refused!("UPDATE contract_snapshots SET digest = 'sha256:x'");
    assert_refused!("UPDATE feature_drafts SET source_digest = 'sha256:x'");
    assert_refused!("UPDATE audit_events SET action = 'rewritten'");
    assert_refused!("DELETE FROM audit_events");
    assert_refused!("UPDATE deployment_snapshots SET generation = 99");

    Ok(())
}
