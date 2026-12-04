//! Signed envelopes: the shared vectors in `protocol/fixtures/signatures/` (also asserted by
//! `packages/protocol/src/signature.test.ts`), the NIST ACVP subset, signing refusals and key
//! files.
//!
//! The vectors are generated here, deterministically, from fixed test seeds (anyone can derive
//! these keys: never trust them outside tests). `fixtures_are_reproducible` regenerates them
//! and compares with the committed files; to rewrite them after a deliberate change, run
//!
//! ```sh
//! EACHFORM_WRITE_SIGNATURE_FIXTURES=1 cargo test -p eachform-protocol --test signatures
//! ```
//!
//! then `node packages/protocol/scripts/fixture-digests.ts` and `mise run fmt`. Cases marked
//! `"signedBy": "node"` were signed (hedged, so not reproducible) by
//! `packages/protocol/scripts/node-signed-fixture.ts` and are only verified here.

#![allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)]

mod signature_vectors;

use eachform_protocol::encoding::{base64url_decode, base64url_encode};
use eachform_protocol::signature::{
    EnvelopeSigner, FileSigner, KeyCertificate, KeyFileError, PayloadType, Purpose, SignError,
    SignatureAlg, SignatureError, SignedEnvelope, Signer, SigningKeyFile, TrustRoot, certify,
    sign_payload, verify_envelope, verify_sync_response,
};
use eachform_protocol::utc::parse_utc_seconds;
use eachform_protocol::{
    ArtifactDescriptor, InstallationIndex, InstallationSnapshot, canonical_json, decode,
};
use serde_json::Value;
use signature_vectors::{
    ALL, NOW, WRITE_ENV, certificate, fixture, fixtures_dir, generate, key, read_json, seed,
};

#[test]
fn fixtures_are_reproducible() {
    let files = generate();
    let write = std::env::var_os(WRITE_ENV).is_some();
    let mut stale = Vec::new();
    for (path, value) in &files {
        let full = fixtures_dir().join(path);
        if write {
            std::fs::create_dir_all(full.parent().unwrap()).unwrap();
            let mut text = serde_json::to_string_pretty(value).unwrap();
            text.push('\n');
            std::fs::write(&full, text).unwrap();
        } else if !full.exists() || read_json(&full) != *value {
            stale.push(path.clone());
        }
    }
    // Node-signed cases are kept as committed.
    let committed = fixtures_dir().join("signatures/envelopes");
    for entry in std::fs::read_dir(committed).unwrap() {
        let name = entry.unwrap().file_name().into_string().unwrap();
        let path = format!("signatures/envelopes/{name}");
        assert!(
            files.contains_key(&path) || name.starts_with("node-"),
            "{path} is not generated"
        );
    }
    assert!(
        stale.is_empty(),
        "stale fixtures (rerun with {WRITE_ENV}=1): {stale:#?}"
    );
}

fn run_case(vectors: &Value, case: &Value) -> Result<(String, String, String), SignatureError> {
    let trust: TrustRoot = decode(
        &canonical_json(&vectors["trustRoots"][case["trustRoot"].as_str().unwrap()]).unwrap(),
    )
    .unwrap();
    let now = case["now"]
        .as_str()
        .unwrap_or(vectors["now"].as_str().unwrap());
    let now = parse_utc_seconds(now).unwrap();
    let path = fixtures_dir()
        .join("signatures")
        .join(case["envelope"].as_str().unwrap());
    let bytes = std::fs::read(path).unwrap();
    let kind = PayloadType::from_name(case["payloadType"].as_str().unwrap()).unwrap();
    macro_rules! verify {
        ($t:ty) => {
            verify_envelope::<$t>(&bytes, &trust, now).map(|verified| {
                (
                    verified.object_digest.as_str().to_owned(),
                    verified.envelope_digest.as_str().to_owned(),
                    verified.key_id,
                )
            })
        };
    }
    match kind {
        PayloadType::KeyCertificate => verify!(KeyCertificate),
        PayloadType::Artifact => verify!(ArtifactDescriptor),
        PayloadType::InstallationSnapshot => verify!(InstallationSnapshot),
        PayloadType::InstallationIndex => verify!(InstallationIndex),
    }
}

#[test]
fn vectors_verify_as_recorded() {
    let vectors = fixture("signatures/vectors.json");
    let mut failures = Vec::new();
    for case in vectors["cases"].as_array().unwrap() {
        let name = case["name"].as_str().unwrap();
        match (run_case(&vectors, case), case.get("error")) {
            (Ok((object, envelope, key_id)), None) => {
                let valid = &case["valid"];
                if valid["objectDigest"] != object.as_str()
                    || valid["envelopeDigest"] != envelope.as_str()
                    || valid["keyId"] != key_id.as_str()
                {
                    failures.push(format!("{name}: verified with other digests or key"));
                }
            }
            (Ok(_), Some(code)) => failures.push(format!("{name}: accepted, expected {code}")),
            (Err(err), None) => failures.push(format!("{name}: rejected: {err}")),
            (Err(err), Some(code)) => {
                let stage = err.stage().map(|stage| stage.as_str());
                if code != err.code() || case.get("stage").and_then(Value::as_str) != stage {
                    failures.push(format!(
                        "{name}: rejected with {} ({stage:?}), expected {code} ({:?})",
                        err.code(),
                        case.get("stage")
                    ));
                }
            }
        }
    }
    assert!(failures.is_empty(), "{failures:#?}");
}

#[test]
fn sync_responses_verify_both_envelopes() {
    let bytes =
        std::fs::read(fixtures_dir().join("valid/runtime-sync-response/latest.json")).unwrap();
    let vectors = fixture("signatures/vectors.json");
    let trust: TrustRoot =
        decode(&canonical_json(&vectors["trustRoots"]["default"]).unwrap()).unwrap();
    let now = parse_utc_seconds(NOW).unwrap();
    let (snapshot, index) = verify_sync_response(&bytes, &trust, now).unwrap();
    assert_eq!(index.payload.snapshot, snapshot.object_digest.as_str());
    let only_b: TrustRoot =
        decode(&canonical_json(&vectors["trustRoots"]["only-b"]).unwrap()).unwrap();
    assert_eq!(
        verify_sync_response(&bytes, &only_b, now)
            .unwrap_err()
            .code(),
        "unknown_root"
    );
}

#[test]
fn acvp_subset_passes() {
    let acvp = fixture("signatures/acvp-slh-dsa-sha2-128s.json");
    let hex = |value: &Value| -> Vec<u8> {
        let text = value.as_str().unwrap();
        (0..text.len())
            .step_by(2)
            .map(|i| u8::from_str_radix(&text[i..i + 2], 16).unwrap())
            .collect()
    };
    for case in acvp["keyGen"].as_array().unwrap() {
        let seed: Vec<u8> = [
            hex(&case["skSeed"]),
            hex(&case["skPrf"]),
            hex(&case["pkSeed"]),
        ]
        .concat();
        let signer = FileSigner::from_seed("acvp", &seed.try_into().unwrap()).unwrap();
        assert_eq!(
            signer.public_key(),
            hex(&case["pk"]).as_slice(),
            "keyGen {}",
            case["tcId"]
        );
        let file = signer.key_file();
        assert_eq!(
            base64url_decode(&file.private_key).unwrap(),
            hex(&case["sk"])
        );
    }
    for case in acvp["sigGen"].as_array().unwrap() {
        let sk = hex(&case["sk"]);
        let file = SigningKeyFile {
            protocol: 1,
            key_id: "acvp".to_owned(),
            alg: SignatureAlg::SlhDsaSha2_128s,
            private_key: base64url_encode(&sk),
            public_key: base64url_encode(&hex(&case["pk"])),
        };
        let signer = FileSigner::from_key_file(&file).unwrap();
        // Hedged ACVP cases fix the randomness; FileSigner draws its own, so only the
        // deterministic ones can be compared byte for byte. Both must verify.
        let signature = if case["deterministic"] == true {
            let signer = signer.deterministic();
            let signature = signer
                .sign(&hex(&case["message"]), &hex(&case["context"]))
                .unwrap();
            assert_eq!(
                signature,
                hex(&case["signature"]),
                "sigGen {}",
                case["tcId"]
            );
            signature
        } else {
            signer
                .sign(&hex(&case["message"]), &hex(&case["context"]))
                .unwrap()
        };
        assert_eq!(signature.len(), 7856);
    }
    for case in acvp["sigVer"].as_array().unwrap() {
        let ok = verify_raw(
            &hex(&case["pk"]),
            &hex(&case["message"]),
            &hex(&case["context"]),
            &hex(&case["signature"]),
        );
        assert_eq!(
            ok,
            case["testPassed"] == true,
            "sigVer {} {}",
            case["tcId"],
            case["reason"]
        );
    }
}

fn verify_raw(public_key: &[u8], message: &[u8], context: &[u8], signature: &[u8]) -> bool {
    eachform_protocol::signature::verify_fips205(public_key, message, context, signature)
}

#[test]
fn signing_refuses_what_a_verifier_would_reject() {
    let root = key("root-2026a");
    let online = key("online-2026-12a");
    let snapshot: InstallationSnapshot = decode(
        &std::fs::read(fixtures_dir().join("valid/installation-snapshot/two-tenants.json"))
            .unwrap(),
    )
    .unwrap();
    let cert = certificate(
        &online,
        "root-2026a",
        &[Purpose::Index],
        NOW,
        "2027-01-01T00:00:00Z",
    );
    let certified = certify(&cert, &root).unwrap();
    let refusal = |result: Result<SignedEnvelope, SignError>| result.unwrap_err();
    assert!(matches!(
        refusal(sign_payload(&snapshot, &online, None)),
        SignError::CertificateMismatch(_)
    ));
    assert!(matches!(
        refusal(sign_payload(&snapshot, &online, Some(&certified))),
        SignError::CertificateMismatch(_)
    ));
    assert!(matches!(
        refusal(sign_payload(&snapshot, &root, Some(&certified))),
        SignError::CertificateMismatch(_)
    ));
    assert!(matches!(
        refusal(certify(&cert, &online)),
        SignError::CertificateMismatch(_)
    ));
    assert!(matches!(
        refusal(sign_payload(&cert, &root, Some(&certified))),
        SignError::CertificateMismatch(_)
    ));
    let mut invalid = snapshot.clone();
    invalid.not_after = invalid.issued_at.clone();
    let all = certify(
        &certificate(&online, "root-2026a", &ALL, NOW, "2027-01-01T00:00:00Z"),
        &root,
    )
    .unwrap();
    assert!(matches!(
        refusal(sign_payload(&invalid, &online, Some(&all))),
        SignError::InvalidPayload(_)
    ));
    // Hedged signing differs every time and still verifies.
    let hedged = FileSigner::from_seed("online-2026-12a", &seed("online-2026-12a")).unwrap();
    let a = sign_payload(&snapshot, &hedged, Some(&all)).unwrap();
    let b = sign_payload(&snapshot, &hedged, Some(&all)).unwrap();
    assert_ne!(a.signature.value, b.signature.value);
    assert_eq!(a.object_digest().unwrap(), b.object_digest().unwrap());
    let trust = TrustRoot {
        protocol: 1,
        roots: vec![root.root_key()],
    };
    let now = parse_utc_seconds(NOW).unwrap();
    for envelope in [a, b] {
        let bytes = canonical_json(&envelope).unwrap();
        verify_envelope::<InstallationSnapshot>(&bytes, &trust, now).unwrap();
    }
}

#[cfg(unix)]
#[test]
fn private_key_files_are_owner_only() {
    use std::os::unix::fs::PermissionsExt as _;

    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("root.key.json");
    let signer = FileSigner::generate("root-test").unwrap();
    signer.write(&path).unwrap();
    let mode = std::fs::metadata(&path).unwrap().permissions().mode() & 0o777;
    assert_eq!(mode, 0o600);
    let loaded = FileSigner::read(&path).unwrap();
    assert_eq!(loaded.public_key(), signer.public_key());
    assert!(
        matches!(signer.write(&path), Err(KeyFileError::Io(_))),
        "never overwrites"
    );
    for mode in [0o640, 0o604, 0o660] {
        std::fs::set_permissions(&path, std::fs::Permissions::from_mode(mode)).unwrap();
        assert!(
            matches!(FileSigner::read(&path), Err(KeyFileError::Permissions(_))),
            "{mode:o}"
        );
    }
    std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o400)).unwrap();
    FileSigner::read(&path).unwrap();
    assert!(!format!("{:?}", signer.key_file()).contains(&signer.key_file().private_key));
}

/// P3X-9: a malformed private key file's error names the stage and the JSON Pointer, never the
/// value (JSON Schema messages quote it).
#[cfg(unix)]
#[test]
fn a_malformed_private_key_file_error_carries_no_key_material() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("root.key.json");
    let signer = FileSigner::generate("root-test").unwrap();
    let mut file = serde_json::to_value(signer.key_file()).unwrap();
    let private = file["privateKey"].as_str().unwrap().to_owned();
    file["privateKey"] = Value::String(format!("{private}=="));
    {
        use std::io::Write as _;
        use std::os::unix::fs::OpenOptionsExt as _;
        let mut out = std::fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .mode(0o600)
            .open(&path)
            .unwrap();
        out.write_all(&serde_json::to_vec(&file).unwrap()).unwrap();
    }
    let err = FileSigner::read(&path).unwrap_err();
    let shown = format!("{err} {err:?}");
    assert!(shown.contains("/privateKey"), "{shown}");
    assert!(!shown.contains(&private[..16]), "{shown}");
}

#[test]
fn inconsistent_key_files_are_refused() {
    let signer = key("root-2026a");
    let other = key("root-2026b");
    let mut file = signer.key_file();
    file.public_key = other.key_file().public_key.clone();
    assert!(matches!(
        FileSigner::from_key_file(&file),
        Err(KeyFileError::Inconsistent)
    ));
    // PK.root that does not belong to the seeds (the private key's own public half replaced).
    let mut private = base64url_decode(&signer.key_file().private_key).unwrap();
    let other_public = base64url_decode(&other.key_file().public_key).unwrap();
    private[32..].copy_from_slice(&other_public);
    let mut file = signer.key_file();
    file.private_key = base64url_encode(&private);
    file.public_key = other.key_file().public_key.clone();
    assert!(matches!(
        FileSigner::from_key_file(&file),
        Err(KeyFileError::Inconsistent)
    ));
}

#[cfg(unix)]
#[test]
fn envelope_signer_from_files_signs_what_verifies() {
    let dir = tempfile::tempdir().unwrap();
    let root = key("root-2026a");
    let online = FileSigner::generate("online-files").unwrap();
    let key_path = dir.path().join("online.key.json");
    let cert_path = dir.path().join("online.cert.json");
    online.write(&key_path).unwrap();
    let cert = certificate(
        &online,
        "root-2026a",
        &ALL,
        "2026-12-01T00:00:00Z",
        "2027-03-01T00:00:00Z",
    );
    let certified = certify(&cert, &root).unwrap();
    std::fs::write(&cert_path, serde_json::to_vec(&certified).unwrap()).unwrap();
    let signer = EnvelopeSigner::from_files(&key_path, &cert_path).unwrap();
    let trust = TrustRoot {
        protocol: 1,
        roots: vec![root.root_key()],
    };
    let now = parse_utc_seconds(NOW).unwrap();
    signer.check(&trust, now).unwrap();
    let snapshot = fixture("valid/installation-snapshot/two-tenants.json");
    let envelope = signer
        .sign_value(PayloadType::InstallationSnapshot, &snapshot)
        .unwrap();
    let bytes = canonical_json(&envelope).unwrap();
    let verified = verify_envelope::<InstallationSnapshot>(&bytes, &trust, now).unwrap();
    assert_eq!(verified.key_id, "online-files");
    // A certificate for another key does not pair with this key.
    let other = certify(
        &certificate(
            &key("online-2026-12a"),
            "root-2026a",
            &ALL,
            NOW,
            "2027-01-01T00:00:00Z",
        ),
        &root,
    )
    .unwrap();
    assert!(EnvelopeSigner::new(Box::new(online), other).is_err());
    let later = parse_utc_seconds("2027-03-01T00:00:00Z").unwrap();
    assert_eq!(
        signer.check(&trust, later).unwrap_err().code(),
        "certificate_expired"
    );
}
