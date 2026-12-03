//! The SLH-DSA signing boundary: key files and the trust root at startup, the certificate's
//! validity bounding snapshot leases, and refusal to sign with an expired certificate.

#![allow(clippy::unwrap_used)]

mod support;

use std::path::{Path, PathBuf};

use adaptive_protocol::signature::{
    FileSigner, KeyCertificate, Purpose, SignatureAlg, Signer as _, TrustRoot, certify,
};
use adaptive_protocol::utc::{format_utc_seconds, now_unix_seconds, parse_utc_seconds};
use app::actions::snapshots;
use app::config::registry::Registry;
use app::services::signer::{self, OnlineSigner};
use laravel::storage;
use laravel::testing::prelude::*;
use support::*;

const MINUTE: i64 = 60;

/// Key files as `adaptive-keytool` writes them, in a fresh directory.
struct KeyFiles {
    dir: PathBuf,
}

impl KeyFiles {
    fn new(not_after: i64) -> Self {
        let dir = std::env::temp_dir().join(format!("p3w-signing-{}", laravel::str::uuid7()));
        std::fs::create_dir_all(&dir).unwrap();
        let root = FileSigner::generate("file-root").unwrap();
        let online = FileSigner::generate("file-online").unwrap();
        let now = now_unix_seconds();
        let certificate = certify(
            &KeyCertificate {
                protocol: 1,
                key_id: "file-online".to_owned(),
                alg: SignatureAlg::SlhDsaSha2_128s,
                public_key: adaptive_protocol::encoding::base64url_encode(online.public_key()),
                purposes: vec![Purpose::Artifact, Purpose::Snapshot, Purpose::Index],
                not_before: format_utc_seconds(now - MINUTE).unwrap(),
                not_after: format_utc_seconds(not_after).unwrap(),
                issuer: "file-root".to_owned(),
            },
            &root,
        )
        .unwrap();
        online.write(&dir.join("online.key.json")).unwrap();
        std::fs::write(dir.join("online.cert.json"), serde_json::to_vec(&certificate).unwrap()).unwrap();
        write_trust(&dir.join("trust-root.json"), &root);
        Self { dir }
    }

    fn path(&self, name: &str) -> PathBuf {
        self.dir.join(name)
    }

    fn load(&self, trust: &str) -> Result<OnlineSigner, String> {
        OnlineSigner::from_files(
            &self.path("online.key.json"),
            &self.path("online.cert.json"),
            &self.path(trust),
            now_unix_seconds(),
        )
    }
}

impl Drop for KeyFiles {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.dir);
    }
}

fn write_trust(path: &Path, root: &FileSigner) {
    let trust = TrustRoot {
        protocol: 1,
        roots: vec![root.root_key()],
    };
    std::fs::write(path, serde_json::to_vec(&trust).unwrap()).unwrap();
}

#[test]
fn key_files_load_only_under_the_trust_root_that_certified_them() {
    let files = KeyFiles::new(now_unix_seconds() + 90 * 86_400);
    let signer = files.load("trust-root.json").unwrap();
    assert_eq!(signer.key_id(), "file-online");
    assert!(!signer.expires_soon(now_unix_seconds()));

    write_trust(
        &files.path("other-root.json"),
        &FileSigner::generate("other-root").unwrap(),
    );
    let error = files.load("other-root.json").unwrap_err();
    assert!(error.contains("unknown_root"), "{error}");

    std::fs::write(files.path("broken.json"), b"{}").unwrap();
    assert!(files.load("broken.json").unwrap_err().starts_with("trust root"));
}

#[test]
fn an_expired_certificate_loads_but_a_soon_expiring_one_is_flagged() {
    let now = now_unix_seconds();
    let soon = KeyFiles::new(now + 3 * 86_400).load("trust-root.json").unwrap();
    assert!(soon.expires_soon(now));

    let expired = app::testing::signer(now - 2 * 86_400, now - 86_400);
    assert_eq!(expired.not_after(), now - 86_400);
}

#[test]
fn partial_configuration_is_reported_as_configured_but_unavailable() {
    let mut registry = Registry {
        blob_disk: "s3".to_owned(),
        build_lease_seconds: 300,
        build_max_attempts: 3,
        retained_generations: 10,
        signing_key_file: None,
        signing_cert_file: None,
        trust_root_file: None,
        show_invite_links: false,
    };
    assert!(!signer::is_configured(&registry));
    registry.signing_key_file = Some("/nonexistent/online.key.json".to_owned());
    assert!(
        signer::is_configured(&registry),
        "a partial setup must fail the boot check"
    );
    let error = signer::from_config(&registry).err().unwrap();
    assert_eq!(error.status(), StatusCode::SERVICE_UNAVAILABLE);
}

/// The certificate ends 30 minutes from now, inside the fixture's one-hour lease.
fn short_certificate() -> Application {
    let now = now_unix_seconds();
    app::testing::configure_unsigned()
        .with_services(move |app| {
            app.instance(app::testing::signer(now - MINUTE, now + 30 * MINUTE));
        })
        .create()
}

#[laravel::test(app = short_certificate)]
async fn snapshot_leases_end_no_later_than_the_signing_certificate(app: Application) -> laravel::Result<()> {
    let _disk = storage::fake("s3")?;
    let fx = fixture().await;
    let (_, run, artifact) = approved_artifact(&app, &fx, "1.1.0").await;

    let latest = app
        .get("/api/v1/runtime/snapshots/latest")
        .token(&fx.runtime_token)
        .await;
    latest.assert_ok();
    let (snapshot, index) = verify_sync(latest.text().as_bytes());
    let certificate = snapshot.certificate.or_abort(500)?;
    let issued = parse_utc_seconds(&snapshot.payload.issued_at).or_abort(500)?;
    let not_after = parse_utc_seconds(&snapshot.payload.not_after).or_abort(500)?;
    assert_eq!(
        snapshot.payload.not_after, certificate.not_after,
        "clamped to the certificate"
    );
    assert!(not_after - issued < fx.environment.lease_seconds);
    assert_eq!(index.payload.not_after, snapshot.payload.not_after);

    // Half of the clamped lease is spent sooner than half the environment's lease.
    app.travel(16.minutes());
    assert_eq!(snapshots::reissue_due().await?.len(), 1);
    assert_eq!(verify_all_generations().await, 2);

    // Past the certificate's end, nothing is signed: approvals and publication fail closed.
    app.travel(15.minutes());
    let error = snapshots::publish(fx.environment.id, app::models::PublishReason::Reissue)
        .await
        .err()
        .or_abort(500)?;
    assert_eq!(error.status(), StatusCode::SERVICE_UNAVAILABLE);
    let (second_run, second) = build_artifact(&app, &fx, &snapshot.payload.contract.digest, "1.2.0").await;
    app.post(format!("/api/v1/builds/{second_run}/approve"))
        .token(&fx.publisher_token)
        .json(json!({ "artifactDigest": second }))
        .await
        .assert_status(503);
    // An envelope signed earlier is still served as it was.
    app.post(format!("/api/v1/builds/{run}/approve"))
        .token(&fx.publisher_token)
        .json(json!({ "artifactDigest": artifact }))
        .await
        .assert_ok();

    Ok(())
}

#[laravel::test]
async fn the_test_app_signs_with_a_real_slh_dsa_key(app: Application) -> laravel::Result<()> {
    let _ = app;
    let signer = signer::resolve().await?;
    assert_eq!(signer.trust_root(), &app::testing::trust_root());
    assert_eq!(signer.trust_root().roots[0].alg, SignatureAlg::SlhDsaSha2_128s);
    assert_eq!(signer.key_id(), app::testing::TEST_ONLINE_KEY_ID);
    Ok(())
}
