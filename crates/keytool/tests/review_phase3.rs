//! P3-X security review (`docs/phase3/security-review.md`): `adaptive-keytool` key file handling.
//!
//! `#[ignore]`d tests assert the property the review expected and fail today; each names its
//! finding (`P3X-n`). Run them with
//! `cargo nextest run -p adaptive-keytool --test review_phase3 --run-ignored only`.

#![allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)]

use std::path::Path;
use std::process::{Command, Output};

fn keytool(dir: &Path, args: &[&str]) -> Output {
    Command::new(env!("CARGO_BIN_EXE_adaptive-keytool"))
        .current_dir(dir)
        .args(args)
        .output()
        .unwrap()
}

/// P3X-9: a private key file that is almost right (here: standard base64 padding added
/// to `privateKey`, a common re-encoding slip) fails the schema stage, and the JSON Schema
/// error quotes the offending value. `adaptive-keytool` prints that error, so the private key
/// lands on stderr (terminal scrollback, CI logs). The same `KeyFileError::Invalid` text reaches
/// any caller that displays it; management's signer avoids it with its own `describe`.
#[test]
#[ignore = "P3X-9: a malformed private key file's schema error prints the private key"]
fn a_malformed_private_key_file_is_never_echoed() {
    let dir = tempfile::tempdir().unwrap();
    let dir = dir.path();
    let generated = keytool(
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
    assert!(generated.status.success());
    let path = dir.join("root.key.json");
    let mut file: serde_json::Value =
        serde_json::from_str(&std::fs::read_to_string(&path).unwrap()).unwrap();
    let private = file["privateKey"].as_str().unwrap().to_owned();
    file["privateKey"] = serde_json::Value::String(format!("{private}=="));
    // Rewrites in place: the file keeps mode 0600, so the permission check passes.
    std::fs::write(&path, serde_json::to_vec_pretty(&file).unwrap()).unwrap();

    let output = keytool(
        dir,
        &[
            "certify",
            "--root",
            "root.key.json",
            "--key",
            "root.pub.json",
            "--purposes",
            "index",
            "--days",
            "30",
            "--out",
            "cert.json",
        ],
    );
    assert!(!output.status.success());
    let printed = format!(
        "{}{}",
        String::from_utf8_lossy(&output.stdout),
        String::from_utf8_lossy(&output.stderr)
    );
    // Even a prefix of the seeds is secret; check a 32-character window of SK.seed.
    assert!(
        !printed.contains(&private[..32]),
        "the private key was printed: {printed}"
    );
}
