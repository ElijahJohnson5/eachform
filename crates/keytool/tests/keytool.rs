//! End-to-end: the `adaptive-keytool` binary generates a root and an online key, certifies the
//! key, exports a trust root, signs a snapshot and verifies it; and it never prints a secret.

#![allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)]

use std::path::{Path, PathBuf};
use std::process::{Command, Output};

fn keytool(dir: &Path, args: &[&str]) -> Output {
    Command::new(env!("CARGO_BIN_EXE_adaptive-keytool"))
        .current_dir(dir)
        .args(args)
        .output()
        .unwrap()
}

fn ok(dir: &Path, args: &[&str]) -> String {
    let output = keytool(dir, args);
    assert!(
        output.status.success(),
        "{args:?}: {}",
        String::from_utf8_lossy(&output.stderr)
    );
    String::from_utf8(output.stdout).unwrap()
}

fn fails(dir: &Path, args: &[&str]) -> String {
    let output = keytool(dir, args);
    assert!(!output.status.success(), "{args:?} succeeded");
    String::from_utf8(output.stderr).unwrap()
}

fn snapshot_fixture() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("../../protocol/fixtures/valid/installation-snapshot/two-tenants.json")
}

fn private_key(dir: &Path, file: &str) -> String {
    let text = std::fs::read_to_string(dir.join(file)).unwrap();
    let value: serde_json::Value = serde_json::from_str(&text).unwrap();
    value["privateKey"].as_str().unwrap().to_owned()
}

#[test]
fn keys_certificates_trust_roots_sign_and_verify() {
    let dir = tempfile::tempdir().unwrap();
    let dir = dir.path();
    let mut printed = String::new();
    printed += &ok(
        dir,
        &[
            "gen-root",
            "--key-id",
            "root-test",
            "--out",
            "root.key.json",
            "--public",
            "root.pub.json",
        ],
    );
    printed += &ok(
        dir,
        &[
            "gen-key",
            "--key-id",
            "online-test",
            "--out",
            "online.key.json",
            "--public",
            "online.pub.json",
        ],
    );
    printed += &ok(
        dir,
        &[
            "certify",
            "--root",
            "root.key.json",
            "--key",
            "online.pub.json",
            "--purposes",
            "snapshot,index",
            "--not-before",
            "2026-12-01T00:00:00Z",
            "--not-after",
            "2027-03-01T00:00:00Z",
            "--out",
            "online.cert.json",
        ],
    );
    printed += &ok(
        dir,
        &[
            "trust-root",
            "--root",
            "root.pub.json",
            "--out",
            "trust.json",
        ],
    );
    let snapshot = snapshot_fixture();
    let snapshot = snapshot.to_str().unwrap();
    printed += &ok(
        dir,
        &[
            "sign",
            "--key",
            "online.key.json",
            "--certificate",
            "online.cert.json",
            "--type",
            "snapshot",
            "--payload",
            snapshot,
            "--out",
            "snapshot.envelope.json",
        ],
    );
    let verified = ok(
        dir,
        &[
            "verify",
            "--trust",
            "trust.json",
            "--type",
            "snapshot",
            "--now",
            "2026-12-03T10:00:00Z",
            "snapshot.envelope.json",
        ],
    );
    assert!(
        verified.contains("valid adaptive/installation-snapshot"),
        "{verified}"
    );
    assert!(verified.contains("object digest sha256:"), "{verified}");
    assert!(
        verified.contains("signed by online-test (root root-test)"),
        "{verified}"
    );
    printed += &verified;
    let certificate = ok(
        dir,
        &[
            "verify",
            "--trust",
            "trust.json",
            "--type",
            "key-certificate",
            "--now",
            "2026-12-03T10:00:00Z",
            "online.cert.json",
        ],
    );
    assert!(
        certificate.contains("valid adaptive/key-certificate"),
        "{certificate}"
    );

    // No secret is ever printed.
    for file in ["root.key.json", "online.key.json"] {
        let secret = private_key(dir, file);
        assert!(!printed.contains(&secret[..20]), "{file} printed");
    }

    // Verification failures name the error code.
    let expired = fails(
        dir,
        &[
            "verify",
            "--trust",
            "trust.json",
            "--type",
            "snapshot",
            "--now",
            "2027-03-01T00:00:00Z",
            "snapshot.envelope.json",
        ],
    );
    assert!(expired.contains("certificate_expired"), "{expired}");
    let wrong_type = fails(
        dir,
        &[
            "verify",
            "--trust",
            "trust.json",
            "--type",
            "index",
            "--now",
            "2026-12-03T10:00:00Z",
            "snapshot.envelope.json",
        ],
    );
    assert!(wrong_type.contains("wrong_payload_type"), "{wrong_type}");
    let unpurposed = fails(
        dir,
        &[
            "sign",
            "--key",
            "online.key.json",
            "--certificate",
            "online.cert.json",
            "--type",
            "artifact",
            "--payload",
            snapshot,
            "--out",
            "artifact.envelope.json",
        ],
    );
    assert!(unpurposed.contains("schema"), "{unpurposed}");

    // Never overwrites, and refuses private keys others can read.
    let exists = fails(
        dir,
        &[
            "gen-root",
            "--key-id",
            "root-test",
            "--out",
            "root.key.json",
            "--public",
            "other.pub.json",
        ],
    );
    assert!(exists.contains("root.key.json"), "{exists}");
    let refused = fails(
        dir,
        &[
            "trust-root",
            "--root",
            "root.key.json",
            "--out",
            "trust2.json",
        ],
    );
    assert!(refused.contains("not a public key file"), "{refused}");
    assert!(!refused.contains(&private_key(dir, "root.key.json")[..20]));
}

#[cfg(unix)]
#[test]
fn refuses_group_or_world_readable_private_keys() {
    use std::os::unix::fs::PermissionsExt as _;

    let dir = tempfile::tempdir().unwrap();
    let dir = dir.path();
    ok(
        dir,
        &[
            "gen-root",
            "--key-id",
            "root-test",
            "--out",
            "root.key.json",
            "--public",
            "root.pub.json",
        ],
    );
    let mode = std::fs::metadata(dir.join("root.key.json"))
        .unwrap()
        .permissions()
        .mode()
        & 0o777;
    assert_eq!(mode, 0o600);
    ok(
        dir,
        &[
            "gen-key",
            "--key-id",
            "online-test",
            "--out",
            "online.key.json",
            "--public",
            "online.pub.json",
        ],
    );
    std::fs::set_permissions(
        dir.join("root.key.json"),
        std::fs::Permissions::from_mode(0o644),
    )
    .unwrap();
    let refused = fails(
        dir,
        &[
            "certify",
            "--root",
            "root.key.json",
            "--key",
            "online.pub.json",
            "--purposes",
            "index",
            "--days",
            "30",
            "--out",
            "cert.json",
        ],
    );
    assert!(refused.contains("chmod 600"), "{refused}");
    assert!(!dir.join("cert.json").exists());
}

#[test]
fn usage_errors_exit_2() {
    let dir = tempfile::tempdir().unwrap();
    let output = keytool(
        dir.path(),
        &[
            "gen-root", "--key-id", "Bad Id", "--out", "a", "--public", "b",
        ],
    );
    assert_eq!(output.status.code(), Some(2));
    let output = keytool(dir.path(), &["frobnicate"]);
    assert_eq!(output.status.code(), Some(2));
}

fn fixture(path: &str) -> String {
    PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("../../protocol/fixtures")
        .join(path)
        .to_str()
        .unwrap()
        .to_owned()
}

fn keys_and_trust(dir: &Path) {
    ok(
        dir,
        &[
            "gen-root",
            "--key-id",
            "root-test",
            "--out",
            "root.key.json",
            "--public",
            "root.pub.json",
        ],
    );
    ok(
        dir,
        &[
            "gen-key",
            "--key-id",
            "online-test",
            "--out",
            "online.key.json",
            "--public",
            "online.pub.json",
        ],
    );
    ok(
        dir,
        &[
            "trust-root",
            "--root",
            "root.pub.json",
            "--out",
            "trust.json",
        ],
    );
}

/// P3X-13: online certificates last at most 400 days; `certify` refuses more and defaults to
/// 90 days.
#[test]
fn certificates_last_at_most_400_days() {
    let dir = tempfile::tempdir().unwrap();
    let dir = dir.path();
    keys_and_trust(dir);
    let certify = |extra: &[&str], out: &str| {
        let mut args = vec![
            "certify",
            "--root",
            "root.key.json",
            "--key",
            "online.pub.json",
            "--purposes",
            "index",
            "--not-before",
            "2026-12-01T00:00:00Z",
            "--out",
            out,
        ];
        args.extend_from_slice(extra);
        keytool(dir, &args)
    };
    for extra in [
        &["--days", "401"][..],
        &["--days", "3650"][..],
        &["--not-after", "2028-01-05T00:00:01Z"][..],
    ] {
        let output = certify(extra, "long.cert.json");
        assert_eq!(output.status.code(), Some(2), "{extra:?}");
        assert!(
            String::from_utf8_lossy(&output.stderr).contains("400"),
            "{extra:?}"
        );
        assert!(!dir.join("long.cert.json").exists());
    }
    assert!(
        certify(&["--days", "400"], "max.cert.json")
            .status
            .success()
    );
    assert!(certify(&[], "default.cert.json").status.success());
    let default: serde_json::Value =
        serde_json::from_str(&std::fs::read_to_string(dir.join("default.cert.json")).unwrap())
            .unwrap();
    assert_eq!(default["payload"]["notAfter"], "2027-03-01T00:00:00Z");
}

/// `verify --type sync-response` checks a whole sync response: both envelopes, and the index
/// bound to the snapshot.
#[test]
fn verifies_a_whole_sync_response() {
    let dir = tempfile::tempdir().unwrap();
    let dir = dir.path();
    keys_and_trust(dir);
    ok(
        dir,
        &[
            "certify",
            "--root",
            "root.key.json",
            "--key",
            "online.pub.json",
            "--purposes",
            "snapshot,index",
            "--not-before",
            "2026-12-01T00:00:00Z",
            "--days",
            "90",
            "--out",
            "online.cert.json",
        ],
    );
    for (kind, payload, out) in [
        (
            "snapshot",
            "valid/installation-snapshot/two-tenants.json",
            "snapshot.json",
        ),
        (
            "index",
            "valid/installation-index/two-tenants.json",
            "index.json",
        ),
        (
            "index",
            "valid/installation-index/no-guards.json",
            "other-index.json",
        ),
    ] {
        let payload = fixture(payload);
        ok(
            dir,
            &[
                "sign",
                "--key",
                "online.key.json",
                "--certificate",
                "online.cert.json",
                "--type",
                kind,
                "--payload",
                &payload,
                "--out",
                out,
            ],
        );
    }
    let read = |file: &str| -> serde_json::Value {
        serde_json::from_str(&std::fs::read_to_string(dir.join(file)).unwrap()).unwrap()
    };
    let write = |file: &str, index: &str| {
        let response =
            serde_json::json!({ "snapshot": read("snapshot.json"), "index": read(index) });
        std::fs::write(dir.join(file), serde_json::to_vec(&response).unwrap()).unwrap();
    };
    let verify = |file: &'static str| {
        [
            "verify",
            "--trust",
            "trust.json",
            "--type",
            "sync-response",
            "--now",
            "2026-12-03T10:00:00Z",
            file,
        ]
    };
    write("response.json", "index.json");
    let verified = ok(dir, &verify("response.json"));
    assert!(
        verified.contains("valid adaptive/installation-snapshot")
            && verified.contains("valid adaptive/installation-index"),
        "{verified}"
    );
    // An index of another snapshot is refused at the semantic stage.
    write("mismatch.json", "other-index.json");
    let refused = fails(dir, &verify("mismatch.json"));
    assert!(refused.contains("semantic"), "{refused}");
}
