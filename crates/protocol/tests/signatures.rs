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

use std::collections::BTreeMap;
use std::path::{Path, PathBuf};

use eachform_protocol::encoding::{base64url_decode, base64url_encode};
use eachform_protocol::signature::{
    EnvelopeSigner, FileSigner, KeyCertificate, KeyFileError, PayloadType, Purpose, SignError,
    SignatureAlg, SignatureBlock, SignatureError, SignedEnvelope, Signer, SigningKeyFile,
    TrustRoot, certify, sign_payload, sign_value, signing_message, verify_envelope,
    verify_sync_response,
};
use eachform_protocol::utc::parse_utc_seconds;
use eachform_protocol::{
    ArtifactDescriptor, InstallationIndex, InstallationSnapshot, canonical_json, decode,
    digest_json,
};
use serde_json::{Value, json};
use sha2::{Digest as _, Sha256};

const NOW: &str = "2026-12-03T10:00:00Z";
const WRITE_ENV: &str = "EACHFORM_WRITE_SIGNATURE_FIXTURES";

fn fixtures_dir() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../protocol/fixtures")
}

fn read_json(path: &Path) -> Value {
    let bytes = std::fs::read(path).unwrap_or_else(|err| panic!("{}: {err}", path.display()));
    serde_json::from_slice(&bytes).unwrap()
}

fn fixture(path: &str) -> Value {
    read_json(&fixtures_dir().join(path))
}

/// Fixed test seed for a key id: `SHA-256(label 0) || SHA-256(label 1)[..16]`. The `adaptive`
/// label is fixture identity, not a missed rename: it derives the committed signature fixtures.
fn seed(key_id: &str) -> [u8; 48] {
    let a = Sha256::digest(format!("adaptive test key {key_id} 0").as_bytes());
    let b = Sha256::digest(format!("adaptive test key {key_id} 1").as_bytes());
    let mut out = [0; 48];
    out[..32].copy_from_slice(&a);
    out[32..].copy_from_slice(&b[..16]);
    out
}

fn key(key_id: &str) -> FileSigner {
    FileSigner::from_seed(key_id, &seed(key_id))
        .unwrap()
        .deterministic()
}

fn certificate(
    key: &FileSigner,
    issuer: &str,
    purposes: &[Purpose],
    not_before: &str,
    not_after: &str,
) -> KeyCertificate {
    KeyCertificate {
        protocol: 1,
        key_id: key.key_id().to_owned(),
        alg: SignatureAlg::SlhDsaSha2_128s,
        public_key: base64url_encode(key.public_key()),
        purposes: purposes.to_vec(),
        not_before: not_before.to_owned(),
        not_after: not_after.to_owned(),
        issuer: issuer.to_owned(),
    }
}

const ALL: [Purpose; 3] = [Purpose::Artifact, Purpose::Snapshot, Purpose::Index];

/// Signs `payload` as `payload_type` without any validation: for vectors whose fault the
/// verifier must find.
fn raw_envelope(
    signer: &dyn Signer,
    payload_type: PayloadType,
    payload: &Value,
    certificate: Option<&SignedEnvelope>,
) -> SignedEnvelope {
    let canonical = canonical_json(payload).unwrap();
    let message = signing_message(payload_type, &canonical);
    let signature = signer
        .sign(&message, payload_type.as_str().as_bytes())
        .unwrap();
    SignedEnvelope {
        protocol: 1,
        payload_type,
        payload: payload.as_object().unwrap().clone(),
        signature: SignatureBlock {
            key_id: signer.key_id().to_owned(),
            alg: SignatureAlg::SlhDsaSha2_128s,
            value: base64url_encode(&signature),
        },
        certificate: certificate.map(|certificate| Box::new(certificate.clone())),
    }
}

fn to_value(envelope: &SignedEnvelope) -> Value {
    serde_json::to_value(envelope).unwrap()
}

/// Flips one bit in the middle of a base64url signature, keeping it canonical.
fn flip_signature_bit(value: &mut Value) {
    let text = value.as_str().unwrap();
    let mut bytes = base64url_decode(text).unwrap();
    let middle = bytes.len() / 2;
    bytes[middle] ^= 0x01;
    *value = json!(base64url_encode(&bytes));
}

/// One vector: an envelope file and what verifying it as `payload_type` must give.
struct Case {
    name: &'static str,
    envelope: Value,
    payload_type: PayloadType,
    trust: &'static str,
    now: Option<&'static str>,
    error: Option<(&'static str, Option<&'static str>)>,
    comment: &'static str,
}

impl Case {
    fn valid(
        name: &'static str,
        envelope: Value,
        payload_type: PayloadType,
        comment: &'static str,
    ) -> Self {
        Self {
            name,
            envelope,
            payload_type,
            trust: "default",
            now: None,
            error: None,
            comment,
        }
    }

    fn invalid(
        name: &'static str,
        envelope: Value,
        payload_type: PayloadType,
        code: &'static str,
        stage: Option<&'static str>,
        comment: &'static str,
    ) -> Self {
        Self {
            name,
            envelope,
            payload_type,
            trust: "default",
            now: None,
            error: Some((code, stage)),
            comment,
        }
    }

    fn trust(mut self, trust: &'static str) -> Self {
        self.trust = trust;
        self
    }

    fn at(mut self, now: &'static str) -> Self {
        self.now = Some(now);
        self
    }
}

/// Every generated file, by path relative to `protocol/fixtures`.
#[allow(clippy::too_many_lines)]
fn generate() -> BTreeMap<String, Value> {
    let root_a = key("root-2026a");
    let root_b = key("root-2026b");
    let untrusted = key("root-untrusted");
    let online = key("online-2026-12a");
    let rotated = key("online-2026-12b");
    let index_only = key("online-index-only");

    let snapshot = fixture("valid/installation-snapshot/two-tenants.json");
    let index = fixture("valid/installation-index/two-tenants.json");
    let artifact = fixture("valid/artifact-descriptor/installation-compliance.json");

    let online_cert = certificate(
        &online,
        "root-2026a",
        &ALL,
        "2026-12-01T00:00:00Z",
        "2027-03-01T00:00:00Z",
    );
    let online_certified = certify(&online_cert, &root_a).unwrap();
    let rotated_certified = certify(
        &certificate(
            &rotated,
            "root-2026b",
            &ALL,
            "2026-12-01T00:00:00Z",
            "2027-03-01T00:00:00Z",
        ),
        &root_b,
    )
    .unwrap();
    let sign = |payload: &Value, payload_type: PayloadType| {
        sign_value(payload_type, payload, &online, Some(&online_certified)).unwrap()
    };
    let snapshot_envelope = sign(&snapshot, PayloadType::InstallationSnapshot);
    let index_envelope = sign(&index, PayloadType::InstallationIndex);

    let mut cases = vec![
        Case::valid(
            "snapshot",
            to_value(&snapshot_envelope),
            PayloadType::InstallationSnapshot,
            "An installation snapshot signed by online-2026-12a, certified by root-2026a.",
        ),
        Case::valid(
            "index",
            to_value(&index_envelope),
            PayloadType::InstallationIndex,
            "The index of that snapshot, same key.",
        ),
        Case::valid(
            "artifact",
            to_value(&sign(&artifact, PayloadType::Artifact)),
            PayloadType::Artifact,
            "An approved artifact descriptor.",
        ),
        Case::valid(
            "key-certificate",
            to_value(&online_certified),
            PayloadType::KeyCertificate,
            "A key certificate verified on its own (root-signed, no certificate).",
        ),
        Case::valid(
            "rotated-root",
            to_value(
                &sign_value(
                    PayloadType::InstallationSnapshot,
                    &snapshot,
                    &rotated,
                    Some(&rotated_certified),
                )
                .unwrap(),
            ),
            PayloadType::InstallationSnapshot,
            "Signed under the second trusted root (rotation).",
        ),
        Case::valid(
            "certificate-not-before-boundary",
            to_value(&snapshot_envelope),
            PayloadType::InstallationSnapshot,
            "Verified exactly at the certificate's notBefore (inclusive).",
        )
        .at("2026-12-01T00:00:00Z"),
        Case::invalid(
            "certificate-not-after-boundary",
            to_value(&snapshot_envelope),
            PayloadType::InstallationSnapshot,
            "certificate_expired",
            None,
            "Verified exactly at the certificate's notAfter (exclusive).",
        )
        .at("2027-03-01T00:00:00Z"),
        Case::invalid(
            "certificate-not-yet-valid",
            to_value(&snapshot_envelope),
            PayloadType::InstallationSnapshot,
            "certificate_not_yet_valid",
            None,
            "One second before notBefore.",
        )
        .at("2026-11-30T23:59:59Z"),
        Case::invalid(
            "root-not-trusted",
            to_value(&snapshot_envelope),
            PayloadType::InstallationSnapshot,
            "unknown_root",
            None,
            "The trust root lists only root-2026b.",
        )
        .trust("only-b"),
    ];

    // Certificates with a fault.
    let untrusted_certified = certify(
        &certificate(
            &online,
            "root-untrusted",
            &ALL,
            "2026-12-01T00:00:00Z",
            "2027-03-01T00:00:00Z",
        ),
        &untrusted,
    )
    .unwrap();
    cases.push(Case::invalid(
        "wrong-root",
        to_value(
            &sign_value(
                PayloadType::InstallationSnapshot,
                &snapshot,
                &online,
                Some(&untrusted_certified),
            )
            .unwrap(),
        ),
        PayloadType::InstallationSnapshot,
        "unknown_root",
        None,
        "The certificate is signed by a root that is not trusted.",
    ));
    let expired = certify(
        &certificate(
            &online,
            "root-2026a",
            &ALL,
            "2026-01-01T00:00:00Z",
            "2026-06-01T00:00:00Z",
        ),
        &root_a,
    )
    .unwrap();
    cases.push(Case::invalid(
        "certificate-expired",
        to_value(
            &sign_value(
                PayloadType::InstallationSnapshot,
                &snapshot,
                &online,
                Some(&expired),
            )
            .unwrap(),
        ),
        PayloadType::InstallationSnapshot,
        "certificate_expired",
        None,
        "The certificate ended in June 2026.",
    ));
    let index_only_certified = certify(
        &certificate(
            &index_only,
            "root-2026a",
            &[Purpose::Index],
            "2026-12-01T00:00:00Z",
            "2027-03-01T00:00:00Z",
        ),
        &root_a,
    )
    .unwrap();
    cases.push(Case::invalid(
        "wrong-purpose",
        to_value(&raw_envelope(
            &index_only,
            PayloadType::InstallationSnapshot,
            &snapshot,
            Some(&index_only_certified),
        )),
        PayloadType::InstallationSnapshot,
        "wrong_purpose",
        None,
        "A key certified only for indexes signed a snapshot.",
    ));
    cases.push(Case::invalid(
        "key-mismatch",
        to_value(&raw_envelope(
            &rotated,
            PayloadType::InstallationSnapshot,
            &snapshot,
            Some(&online_certified),
        )),
        PayloadType::InstallationSnapshot,
        "key_mismatch",
        None,
        "Signed by online-2026-12b while carrying online-2026-12a's certificate.",
    ));
    let mut stolen = raw_envelope(
        &rotated,
        PayloadType::InstallationSnapshot,
        &snapshot,
        Some(&online_certified),
    );
    stolen.signature.key_id = "online-2026-12a".to_owned();
    cases.push(Case::invalid(
        "key-relabelled",
        to_value(&stolen),
        PayloadType::InstallationSnapshot,
        "signature_invalid",
        None,
        "Signed by online-2026-12b, relabelled as online-2026-12a.",
    ));
    let mut tampered_cert = to_value(&snapshot_envelope);
    tampered_cert["certificate"]["payload"]["notAfter"] = json!("2036-03-01T00:00:00Z");
    cases.push(Case::invalid(
        "certificate-tampered",
        tampered_cert,
        PayloadType::InstallationSnapshot,
        "certificate_signature_invalid",
        None,
        "The certificate's notAfter was extended after the root signed it.",
    ));
    let mut cert_purpose_added = to_value(
        &sign_value(
            PayloadType::InstallationIndex,
            &index,
            &index_only,
            Some(&index_only_certified),
        )
        .unwrap(),
    );
    cert_purpose_added["certificate"]["payload"]["purposes"] = json!(["index", "snapshot"]);
    cases.push(Case::invalid(
        "certificate-purpose-added",
        cert_purpose_added,
        PayloadType::InstallationIndex,
        "certificate_signature_invalid",
        None,
        "A purpose was added to the certificate after the root signed it.",
    ));
    let mut wrong_issuer = online_cert.clone();
    wrong_issuer.issuer = "root-2026b".to_owned();
    let wrong_issuer = raw_envelope(
        &root_a,
        PayloadType::KeyCertificate,
        &serde_json::to_value(&wrong_issuer).unwrap(),
        None,
    );
    cases.push(Case::invalid(
        "issuer-mismatch",
        to_value(&raw_envelope(
            &online,
            PayloadType::InstallationSnapshot,
            &snapshot,
            Some(&wrong_issuer),
        )),
        PayloadType::InstallationSnapshot,
        "issuer_mismatch",
        None,
        "root-2026a signed a certificate that names root-2026b as issuer.",
    ));
    let mut self_cert = serde_json::to_value(certificate(
        &root_a,
        "root-2026a",
        &ALL,
        "2026-12-01T00:00:00Z",
        "2027-03-01T00:00:00Z",
    ))
    .unwrap();
    self_cert["keyId"] = json!("root-2026a");
    let self_certified = raw_envelope(&root_a, PayloadType::KeyCertificate, &self_cert, None);
    cases.push(Case::invalid(
        "certificate-self-signed",
        to_value(&raw_envelope(
            &root_a,
            PayloadType::InstallationSnapshot,
            &snapshot,
            Some(&self_certified),
        )),
        PayloadType::InstallationSnapshot,
        "invalid_certificate",
        Some("semantic"),
        "A root certified itself as an online key (keyId equals issuer).",
    ));
    let mut long_cert = serde_json::to_value(&online_cert).unwrap();
    long_cert["notAfter"] = json!("2028-01-05T00:00:01Z");
    let long_certified = raw_envelope(&root_a, PayloadType::KeyCertificate, &long_cert, None);
    cases.push(Case::invalid(
        "certificate-lifetime-over-400-days",
        to_value(&raw_envelope(
            &online,
            PayloadType::InstallationSnapshot,
            &snapshot,
            Some(&long_certified),
        )),
        PayloadType::InstallationSnapshot,
        "invalid_certificate",
        Some("semantic"),
        "The root signed a certificate valid for 400 days and one second (ADR-0010 caps it at 400 days).",
    ));
    let mut bad_key = serde_json::to_value(&online_cert).unwrap();
    let mut public = bad_key["publicKey"].as_str().unwrap().to_owned();
    public.pop();
    public.push('B');
    bad_key["publicKey"] = json!(public);
    let bad_key_certified = raw_envelope(&root_a, PayloadType::KeyCertificate, &bad_key, None);
    cases.push(Case::invalid(
        "certificate-public-key-non-canonical",
        to_value(&raw_envelope(
            &online,
            PayloadType::InstallationSnapshot,
            &snapshot,
            Some(&bad_key_certified),
        )),
        PayloadType::InstallationSnapshot,
        "invalid_certificate",
        Some("schema"),
        "The root signed a certificate whose base64url public key has non-zero trailing bits.",
    ));
    let mut big_cert = serde_json::to_value(&online_cert).unwrap();
    big_cert["padding"] = json!("x".repeat(5000));
    let big_certified = raw_envelope(&root_a, PayloadType::KeyCertificate, &big_cert, None);
    cases.push(Case::invalid(
        "certificate-oversize",
        to_value(&raw_envelope(&online, PayloadType::InstallationSnapshot, &snapshot, Some(&big_certified))),
        PayloadType::InstallationSnapshot,
        "invalid_certificate",
        Some("limits"),
        "The certificate payload is over the 4 KiB key-certificate limit (checked before its signature).",
    ));
    let expired_standalone = to_value(&expired);
    cases.push(Case::invalid(
        "key-certificate-expired",
        expired_standalone,
        PayloadType::KeyCertificate,
        "certificate_expired",
        None,
        "An expired key certificate verified on its own.",
    ));

    // Payload and signature faults.
    let mut tampered = to_value(&snapshot_envelope);
    tampered["payload"]["generation"] = json!(43);
    cases.push(Case::invalid(
        "payload-tampered",
        tampered,
        PayloadType::InstallationSnapshot,
        "signature_invalid",
        None,
        "The generation was raised after signing.",
    ));
    let mut flipped = to_value(&snapshot_envelope);
    flip_signature_bit(&mut flipped["signature"]["value"]);
    cases.push(Case::invalid(
        "signature-tampered",
        flipped,
        PayloadType::InstallationSnapshot,
        "signature_invalid",
        None,
        "One bit of the signature flipped (still canonical base64url).",
    ));
    let mut swapped = to_value(&snapshot_envelope);
    swapped["signature"]["value"] = to_value(&index_envelope)["signature"]["value"].clone();
    cases.push(Case::invalid(
        "signature-from-other-payload",
        swapped,
        PayloadType::InstallationSnapshot,
        "signature_invalid",
        None,
        "A valid signature of the index, attached to the snapshot.",
    ));
    cases.push(Case::invalid(
        "wrong-payload-type",
        to_value(&index_envelope),
        PayloadType::InstallationSnapshot,
        "wrong_payload_type",
        None,
        "An index envelope verified as a snapshot.",
    ));
    let mut relabelled = to_value(&snapshot_envelope);
    relabelled["payloadType"] = json!("adaptive/installation-index");
    cases.push(Case::invalid("payload-type-relabelled", relabelled, PayloadType::InstallationIndex,
        "signature_invalid", None,
        "A snapshot envelope relabelled as an index: the payload type is part of the signed message and the context."));
    let artifact_signed_as_snapshot = raw_envelope(
        &online,
        PayloadType::Artifact,
        &snapshot,
        Some(&online_certified),
    );
    let mut relabelled_artifact = to_value(&artifact_signed_as_snapshot);
    relabelled_artifact["payloadType"] = json!("adaptive/installation-snapshot");
    cases.push(Case::invalid(
        "signed-under-another-type",
        relabelled_artifact,
        PayloadType::InstallationSnapshot,
        "signature_invalid",
        None,
        "A snapshot payload signed as adaptive/artifact, then relabelled as a snapshot.",
    ));
    let mut bad_payload = snapshot.clone();
    bad_payload["notAfter"] = json!("2026-12-02T10:00:00Z");
    cases.push(Case::invalid(
        "payload-invalid-semantic",
        to_value(&raw_envelope(
            &online,
            PayloadType::InstallationSnapshot,
            &bad_payload,
            Some(&online_certified),
        )),
        PayloadType::InstallationSnapshot,
        "invalid_payload",
        Some("semantic"),
        "A correctly signed snapshot whose notAfter is before issuedAt.",
    ));
    let mut extra_payload = snapshot;
    extra_payload["note"] = json!("unexpected");
    cases.push(Case::invalid(
        "payload-extra-member",
        to_value(&raw_envelope(
            &online,
            PayloadType::InstallationSnapshot,
            &extra_payload,
            Some(&online_certified),
        )),
        PayloadType::InstallationSnapshot,
        "invalid_payload",
        Some("schema"),
        "A correctly signed snapshot with a member the schema does not allow.",
    ));

    // Envelope shape faults.
    let mut unknown_alg = to_value(&snapshot_envelope);
    unknown_alg["signature"]["alg"] = json!("slh-dsa-sha2-128f");
    cases.push(Case::invalid(
        "unknown-alg",
        unknown_alg,
        PayloadType::InstallationSnapshot,
        "invalid_envelope",
        Some("schema"),
        "v1 accepts slh-dsa-sha2-128s only.",
    ));
    let mut long_signature = to_value(&snapshot_envelope);
    let mut bytes =
        base64url_decode(long_signature["signature"]["value"].as_str().unwrap()).unwrap();
    bytes.push(0);
    long_signature["signature"]["value"] = json!(base64url_encode(&bytes));
    cases.push(Case::invalid(
        "signature-too-long",
        long_signature,
        PayloadType::InstallationSnapshot,
        "invalid_envelope",
        Some("schema"),
        "7,857 bytes: the length is fixed by the algorithm.",
    ));
    let mut short_signature = to_value(&snapshot_envelope);
    let mut bytes =
        base64url_decode(short_signature["signature"]["value"].as_str().unwrap()).unwrap();
    bytes.pop();
    short_signature["signature"]["value"] = json!(base64url_encode(&bytes));
    cases.push(Case::invalid(
        "signature-too-short",
        short_signature,
        PayloadType::InstallationSnapshot,
        "invalid_envelope",
        Some("schema"),
        "7,855 bytes.",
    ));
    let mut non_canonical = to_value(&snapshot_envelope);
    let mut text = non_canonical["signature"]["value"]
        .as_str()
        .unwrap()
        .to_owned();
    let last = text.pop().unwrap();
    // The last character carries 2 trailing bits; set one of them.
    let alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
    let position = alphabet.find(last).unwrap();
    text.push(alphabet.as_bytes()[position | 1] as char);
    non_canonical["signature"]["value"] = json!(text);
    cases.push(Case::invalid(
        "signature-non-canonical-base64",
        non_canonical,
        PayloadType::InstallationSnapshot,
        "invalid_envelope",
        Some("schema"),
        "Non-zero trailing bits in the last base64url character.",
    ));
    let mut padded = to_value(&snapshot_envelope);
    let text = format!("{}=", padded["signature"]["value"].as_str().unwrap());
    padded["signature"]["value"] = json!(text);
    cases.push(Case::invalid(
        "signature-padded",
        padded,
        PayloadType::InstallationSnapshot,
        "invalid_envelope",
        Some("schema"),
        "base64url is unpadded.",
    ));
    let mut extra = to_value(&snapshot_envelope);
    extra["signedAt"] = json!("2026-12-03T10:00:00Z");
    cases.push(Case::invalid(
        "envelope-extra-member",
        extra,
        PayloadType::InstallationSnapshot,
        "invalid_envelope",
        Some("schema"),
        "The envelope is a closed object.",
    ));
    let mut extra_signature = to_value(&snapshot_envelope);
    extra_signature["signature"]["certificateDigest"] =
        json!(digest_json(&online_certified).unwrap().as_str());
    cases.push(Case::invalid(
        "signature-extra-member",
        extra_signature,
        PayloadType::InstallationSnapshot,
        "invalid_envelope",
        Some("schema"),
        "The signature block is a closed object.",
    ));
    let mut extra_cert = to_value(&snapshot_envelope);
    extra_cert["certificate"]["note"] = json!("x");
    cases.push(Case::invalid(
        "certificate-envelope-extra-member",
        extra_cert,
        PayloadType::InstallationSnapshot,
        "invalid_envelope",
        Some("schema"),
        "The certificate envelope is a closed object.",
    ));
    let mut nested = to_value(&snapshot_envelope);
    nested["certificate"]["certificate"] = to_value(&online_certified);
    cases.push(Case::invalid(
        "certificate-chain-two-levels",
        nested,
        PayloadType::InstallationSnapshot,
        "invalid_envelope",
        Some("schema"),
        "The chain is one level: a certificate carries no certificate.",
    ));
    let mut no_cert = to_value(&snapshot_envelope);
    no_cert.as_object_mut().unwrap().remove("certificate");
    cases.push(Case::invalid(
        "certificate-missing",
        no_cert,
        PayloadType::InstallationSnapshot,
        "invalid_envelope",
        Some("semantic"),
        "Only key certificates have no certificate.",
    ));
    let mut cert_with_cert = to_value(&online_certified);
    cert_with_cert["certificate"] = to_value(&online_certified);
    cases.push(Case::invalid(
        "key-certificate-with-certificate",
        cert_with_cert,
        PayloadType::KeyCertificate,
        "invalid_envelope",
        Some("semantic"),
        "A key certificate is signed directly by a root.",
    ));
    let mut protocol_two = to_value(&snapshot_envelope);
    protocol_two["protocol"] = json!(2);
    cases.push(Case::invalid(
        "protocol-2",
        protocol_two,
        PayloadType::InstallationSnapshot,
        "invalid_envelope",
        Some("schema"),
        "Protocol 1 only.",
    ));

    let trust_roots = json!({
        "default": {"protocol": 1, "roots": [root_a.root_key(), root_b.root_key()]},
        "only-b": {"protocol": 1, "roots": [root_b.root_key()]},
    });
    let mut files = BTreeMap::new();
    let mut vectors = Vec::new();
    let mut shared: BTreeMap<Vec<u8>, String> = BTreeMap::new();
    for case in cases {
        // Cases that verify the same envelope differently share its file.
        let canonical = canonical_json(&case.envelope).unwrap();
        let file = shared
            .entry(canonical)
            .or_insert_with(|| format!("envelopes/{}.json", case.name))
            .clone();
        let mut vector = json!({
            "name": case.name,
            "comment": case.comment,
            "envelope": file,
            "payloadType": case.payload_type.as_str(),
            "trustRoot": case.trust,
        });
        if let Some(now) = case.now {
            vector["now"] = json!(now);
        }
        match case.error {
            None => {
                vector["valid"] = json!({
                    "objectDigest": digest_json(&case.envelope["payload"]).unwrap().as_str(),
                    "envelopeDigest": digest_json(&case.envelope).unwrap().as_str(),
                    "keyId": case.envelope["signature"]["keyId"],
                });
            }
            Some((code, stage)) => {
                vector["error"] = json!(code);
                if let Some(stage) = stage {
                    vector["stage"] = json!(stage);
                }
            }
        }
        vectors.push(vector);
        files.insert(format!("signatures/{file}"), case.envelope);
    }
    // Node-signed cases are not reproducible (hedged): keep the committed ones.
    let committed = fixtures_dir().join("signatures/vectors.json");
    if committed.exists() {
        for case in read_json(&committed)["cases"].as_array().unwrap() {
            if case.get("signedBy").and_then(Value::as_str) == Some("node") {
                vectors.push(case.clone());
            }
        }
    }
    files.insert(
        "signatures/vectors.json".to_owned(),
        json!({
            "$comment": "Signed envelope vectors (protocol/README.md, Signatures). Verify `envelope` as `payloadType` under `trustRoots[trustRoot]` at `now` (the case's, else the top-level one): a `valid` case verifies with those digests and key id, an `error` case fails with that SignatureError code (and, for invalid_*, that stage). Generated by crates/protocol/tests/signatures.rs from fixed test seeds: these keys are public, never trust them outside tests. Cases with `signedBy: node` were signed by packages/protocol/scripts/node-signed-fixture.ts.",
            "now": NOW,
            "trustRoots": trust_roots,
            "cases": vectors,
        }),
    );

    // Document fixtures for the conformance tests.
    files.insert(
        "valid/signed-envelope/snapshot.json".to_owned(),
        to_value(&snapshot_envelope),
    );
    files.insert(
        "valid/signed-envelope/key-certificate.json".to_owned(),
        to_value(&online_certified),
    );
    files.insert(
        "valid/key-certificate/online.json".to_owned(),
        serde_json::to_value(&online_cert).unwrap(),
    );
    files.insert(
        "valid/key-certificate/index-only.json".to_owned(),
        serde_json::to_value(certificate(
            &index_only,
            "root-2026a",
            &[Purpose::Index],
            "2026-12-01T00:00:00Z",
            "2027-03-01T00:00:00Z",
        ))
        .unwrap(),
    );
    files.insert(
        "valid/trust-root/two-roots.json".to_owned(),
        trust_roots["default"].clone(),
    );
    files.insert(
        "valid/public-key/root.json".to_owned(),
        serde_json::to_value(root_a.public_key_file()).unwrap(),
    );
    files.insert(
        "valid/signing-key/test-root.json".to_owned(),
        serde_json::to_value(root_a.key_file()).unwrap(),
    );
    files.insert(
        "valid/runtime-sync-response/latest.json".to_owned(),
        json!({"snapshot": to_value(&snapshot_envelope), "index": to_value(&index_envelope)}),
    );
    files
}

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
