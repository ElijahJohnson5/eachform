//! Approved artifacts that are installed or retained are re-signed under each new online
//! certificate, so their envelopes keep verifying after the old certificate ends (ADR-0008).

mod support;

use adaptive_protocol::signature::SignedEnvelope;
use app::actions::artifact_signatures;
use app::models::Artifact;
use app::support::blobs;
use laravel::storage;
use laravel::testing::prelude::*;
use serde_json::Value;
use support::*;

async fn envelope_of(digest: &str) -> laravel::Result<(String, Value)> {
    let artifact = Artifact::first_where(Artifact::digest.eq(digest))
        .await?
        .or_abort(500)?;
    let envelope = artifact.envelope_digest.or_abort(500)?;
    let body = blobs::get_json(&envelope).await?;
    Ok((envelope, body))
}

/// The envelope digest and body `GET /runtime/artifacts/{digest}` serves.
async fn served(app: &Application, fx: &Fixture, digest: &str) -> laravel::Result<(String, Value)> {
    let response = app
        .get(format!("/api/v1/runtime/artifacts/{digest}"))
        .token(&fx.runtime_token)
        .await;
    response.assert_ok();
    let body: Value = serde_json::from_str(&response.text())?;
    Ok((support::digest(&canonical(&body)), body))
}

#[laravel::test]
async fn installed_artifacts_are_resigned_under_a_new_certificate(app: Application) -> laravel::Result<()> {
    let _disk = storage::fake("s3")?;
    let fx = fixture().await;
    let (contract, _, installed) = approved_artifact(&app, &fx, "1.1.0").await;
    let (run, unused) = build_artifact(&app, &fx, &contract, "1.2.0").await;
    approve(&app, &fx, run, &unused).await;
    install(&app, &fx, "tenant-a", &installed).await.assert_ok();

    // Under the configured certificate nothing is due.
    assert!(artifact_signatures::resign_due().await?.is_empty());

    let (before, _) = envelope_of(&installed).await?;
    let (unused_before, _) = envelope_of(&unused).await?;
    let renewed_until = now() + 200 * 86_400;
    let rotated = app::testing::signer(now() - 60, renewed_until);
    let resigned = artifact_signatures::resign_with(&rotated).await?;
    assert_eq!(resigned.len(), 1, "only the installed artifact: {resigned:?}");
    assert_eq!(resigned[0].digest, installed);
    assert_eq!(resigned[0].previous_envelope, before);

    // Same object digest, a new envelope under the new certificate, served to runtimes.
    let (after, body) = served(&app, &fx, &installed).await?;
    assert_ne!(after, before);
    assert_eq!(after, resigned[0].envelope);
    let verified = verify_artifact(&body);
    assert_eq!(verified.object_digest.as_str(), installed);
    let envelope: SignedEnvelope = serde_json::from_value(body)?;
    assert_eq!(
        artifact_signatures::signed_under(&envelope).map(|(_, end)| end),
        Some(renewed_until)
    );
    // The approval envelope is immutable and stays stored; an artifact nothing installs is not
    // re-signed.
    assert_eq!(envelope_of(&installed).await?.0, before);
    assert!(blobs::get(&before).await.is_ok());
    assert_eq!(envelope_of(&unused).await?.0, unused_before);
    app.assert_database_has(
        "artifact_signatures",
        json!({ "envelope_digest": after, "key_id": app::testing::TEST_ONLINE_KEY_ID, "not_after": renewed_until }),
    )
    .await;

    app.assert_database_has(
        "audit_events",
        json!({ "action": "artifact.resigned", "subject_type": "artifact" }),
    )
    .await;

    // Done once: under the same certificate it is not due again.
    assert!(artifact_signatures::resign_with(&rotated).await?.is_empty());

    Ok(())
}

#[laravel::test]
async fn the_resign_command_reports_what_it_signed(app: Application) -> laravel::Result<()> {
    let _disk = storage::fake("s3")?;
    let result = app.command_args(["artifacts:resign"]).await;
    result.assert_successful();
    // Status lines go to stderr; stdout carries only the re-signed digests.
    assert!(result.error_output().contains("Re-signed 0 artifact(s)."), "{result:?}");
    assert_eq!(result.output(), "");

    Ok(())
}
