//! Cross-language conformance: the same `/protocol/fixtures` files are asserted here and in
//! `packages/protocol/src/conformance.test.ts`. Both must accept every valid fixture with the
//! recorded digest and reject every invalid fixture at the recorded stage.

#![allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)]

use std::collections::BTreeSet;
use std::path::PathBuf;

use eachform_protocol::signature::{
    KeyCertificate, PublicKeyFile, RuntimeSyncResponse, SignedEnvelope, SigningKeyFile, TrustRoot,
};
use eachform_protocol::{
    ActionAuditEvent, ApproveRequest, ArtifactDescriptor, BuildCompleteRequest, BuildCreated,
    BuildHeartbeatRequest, BuildHeartbeatResponse, BuildLease, BuildLeaseRequest, BuildReport,
    BuildRequest, BuildStatus, ContractBundle, ContractRegistration, Digest, Document,
    DraftCreated, EvaluationOutcome, FeatureManifest, FeatureRecord, FeatureStorage, GuardEnvelope,
    GuardResult, InstallationChangeRequest, InstallationIndex, InstallationRequest,
    InstallationSnapshot, InstallationState, JobBeforeCompleteInput, JobKind, KillSwitchPolicy,
    LocalInstallationConfig, RuntimeAck, RuntimeHealthReport, SlotRequest, SlotResolution,
    SlotResponse, SourceBundle, SubmitAuditEvent, SubmitProblem, SubmitRequest, SubmitResponse,
    UiTree, WireDocument, canonical_json, decode, digest_json, parse_document, validate_value,
};
use eachform_protocol::{
    CapabilityCatalog, ChangeFacts, FeaturePlan, NavigationRequest, NavigationResolution,
    PageRequest, PageResolution, PageResponse, PageSubmitRequest, PublishPolicy,
};
use serde_json::{Value, json};

fn fixtures_dir() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../protocol/fixtures")
}

fn read(path: &str) -> Vec<u8> {
    std::fs::read(fixtures_dir().join(path)).unwrap_or_else(|err| panic!("{path}: {err}"))
}

fn read_json(path: &str) -> Value {
    serde_json::from_slice(&read(path)).unwrap()
}

fn document_of(path: &str) -> Document {
    let name = path.split('/').nth(1).unwrap();
    Document::from_name(name).unwrap_or_else(|| panic!("unknown document {name}"))
}

fn list_fixtures(kind: &str) -> BTreeSet<String> {
    let mut out = BTreeSet::new();
    for doc in std::fs::read_dir(fixtures_dir().join(kind)).unwrap() {
        let doc = doc.unwrap().file_name().into_string().unwrap();
        for file in std::fs::read_dir(fixtures_dir().join(kind).join(&doc)).unwrap() {
            let file = file.unwrap().file_name().into_string().unwrap();
            out.insert(format!("{kind}/{doc}/{file}"));
        }
    }
    out
}

fn expectations(kind: &str) -> serde_json::Map<String, Value> {
    read_json("expectations.json")[kind]
        .as_object()
        .unwrap()
        .clone()
}

/// Decodes into the Rust type and returns the digest of the re-serialized value.
fn typed_digest<T: WireDocument>(bytes: &[u8]) -> Digest {
    let typed: T = decode(bytes).unwrap();
    digest_json(&typed).unwrap()
}

fn typed_round_trip(doc: Document, bytes: &[u8]) -> Digest {
    match doc {
        Document::ContractBundle => typed_digest::<ContractBundle>(bytes),
        Document::FeatureManifest => typed_digest::<FeatureManifest>(bytes),
        Document::GuardEnvelope => typed_digest::<GuardEnvelope>(bytes),
        Document::GuardResult => typed_digest::<GuardResult>(bytes),
        Document::EvaluationOutcome => typed_digest::<EvaluationOutcome>(bytes),
        Document::JobBeforeCompleteInputV1 => typed_digest::<JobBeforeCompleteInput>(bytes),
        Document::UiTree => typed_digest::<UiTree>(bytes),
        Document::SlotRequest => typed_digest::<SlotRequest>(bytes),
        Document::SlotResolution => typed_digest::<SlotResolution>(bytes),
        Document::SlotResponse => typed_digest::<SlotResponse>(bytes),
        Document::LocalInstallationConfig => typed_digest::<LocalInstallationConfig>(bytes),
        Document::RuntimeHealth => typed_digest::<RuntimeHealthReport>(bytes),
        Document::FeatureStorage => typed_digest::<FeatureStorage>(bytes),
        Document::FeatureRecord => typed_digest::<FeatureRecord>(bytes),
        Document::SubmitRequest => typed_digest::<SubmitRequest>(bytes),
        Document::SubmitResponse => typed_digest::<SubmitResponse>(bytes),
        Document::SubmitProblem => typed_digest::<SubmitProblem>(bytes),
        Document::ActionAuditEvent => typed_digest::<ActionAuditEvent>(bytes),
        Document::SubmitAuditEvent => typed_digest::<SubmitAuditEvent>(bytes),
        Document::SourceBundle => typed_digest::<SourceBundle>(bytes),
        Document::ArtifactDescriptor => typed_digest::<ArtifactDescriptor>(bytes),
        Document::BuildReport => typed_digest::<BuildReport>(bytes),
        Document::InstallationSnapshot => typed_digest::<InstallationSnapshot>(bytes),
        Document::InstallationIndex => typed_digest::<InstallationIndex>(bytes),
        Document::KillSwitchPolicy => typed_digest::<KillSwitchPolicy>(bytes),
        Document::RuntimeAck => typed_digest::<RuntimeAck>(bytes),
        Document::SignedEnvelope => typed_digest::<SignedEnvelope>(bytes),
        Document::KeyCertificate => typed_digest::<KeyCertificate>(bytes),
        Document::TrustRoot => typed_digest::<TrustRoot>(bytes),
        Document::PublicKey => typed_digest::<PublicKeyFile>(bytes),
        Document::SigningKey => typed_digest::<SigningKeyFile>(bytes),
        Document::RuntimeSyncResponse => typed_digest::<RuntimeSyncResponse>(bytes),
        Document::BuildLeaseRequest => typed_digest::<BuildLeaseRequest>(bytes),
        Document::BuildLease => typed_digest::<BuildLease>(bytes),
        Document::BuildHeartbeatRequest => typed_digest::<BuildHeartbeatRequest>(bytes),
        Document::BuildHeartbeatResponse => typed_digest::<BuildHeartbeatResponse>(bytes),
        Document::BuildCompleteRequest => typed_digest::<BuildCompleteRequest>(bytes),
        Document::ContractRegistration => typed_digest::<ContractRegistration>(bytes),
        Document::DraftCreated => typed_digest::<DraftCreated>(bytes),
        Document::BuildRequest => typed_digest::<BuildRequest>(bytes),
        Document::BuildCreated => typed_digest::<BuildCreated>(bytes),
        Document::BuildStatus => typed_digest::<BuildStatus>(bytes),
        Document::ApproveRequest => typed_digest::<ApproveRequest>(bytes),
        Document::InstallationRequest => typed_digest::<InstallationRequest>(bytes),
        Document::InstallationChangeRequest => typed_digest::<InstallationChangeRequest>(bytes),
        Document::InstallationState => typed_digest::<InstallationState>(bytes),
        Document::NavigationRequest => typed_digest::<NavigationRequest>(bytes),
        Document::NavigationResolution => typed_digest::<NavigationResolution>(bytes),
        Document::PageRequest => typed_digest::<PageRequest>(bytes),
        Document::PageResolution => typed_digest::<PageResolution>(bytes),
        Document::PageResponse => typed_digest::<PageResponse>(bytes),
        Document::PageSubmitRequest => typed_digest::<PageSubmitRequest>(bytes),
        Document::CapabilityCatalog => typed_digest::<CapabilityCatalog>(bytes),
        Document::FeaturePlan => typed_digest::<FeaturePlan>(bytes),
        Document::ChangeFacts => typed_digest::<ChangeFacts>(bytes),
        Document::PublishPolicy => typed_digest::<PublishPolicy>(bytes),
    }
}

#[test]
fn every_fixture_file_has_an_expectation() {
    let valid: BTreeSet<String> = expectations("valid").keys().cloned().collect();
    let invalid: BTreeSet<String> = expectations("invalid").keys().cloned().collect();
    assert_eq!(list_fixtures("valid"), valid);
    assert_eq!(list_fixtures("invalid"), invalid);
    for doc in Document::ALL {
        assert!(valid.iter().any(|path| document_of(path) == doc), "{doc:?}");
        assert!(
            invalid.iter().any(|path| document_of(path) == doc),
            "{doc:?}"
        );
    }
}

#[test]
fn valid_fixtures_pass_with_identical_digests() {
    let mut failures = Vec::new();
    for (path, expected) in expectations("valid") {
        let expected = expected["digest"].as_str().unwrap();
        let doc = document_of(&path);
        let bytes = read(&path);
        let value = match parse_document(doc, &bytes) {
            Ok(value) => value,
            Err(err) => {
                failures.push(format!("{path}: rejected: {err}"));
                continue;
            }
        };
        let digest = digest_json(&value).unwrap();
        if digest.as_str() != expected {
            failures.push(format!("{path}: digest {digest}, TS recorded {expected}"));
        }
        // The typed view must carry every field: re-serializing gives the same canonical bytes.
        let typed = typed_round_trip(doc, &bytes);
        if typed != digest {
            failures.push(format!("{path}: typed round trip changed the digest"));
        }
        // The canonical form is itself valid.
        let canonical = canonical_json(&value).unwrap();
        if let Err(err) = parse_document(doc, &canonical) {
            failures.push(format!("{path}: canonical form rejected: {err}"));
        }
    }
    assert!(failures.is_empty(), "{failures:#?}");
}

#[test]
fn invalid_fixtures_fail_at_the_expected_stage() {
    let mut failures = Vec::new();
    for (path, expected) in expectations("invalid") {
        let expected = expected["stage"].as_str().unwrap();
        match parse_document(document_of(&path), &read(&path)) {
            Ok(_) => failures.push(format!("{path}: accepted, expected {expected}")),
            Err(err) if err.stage().as_str() != expected => {
                failures.push(format!("{path}: rejected at {err}, expected {expected}"));
            }
            Err(_) => {}
        }
    }
    assert!(failures.is_empty(), "{failures:#?}");
}

fn from_hex(hex: &str) -> Vec<u8> {
    (0..hex.len())
        .step_by(2)
        .map(|i| u8::from_str_radix(&hex[i..i + 2], 16).unwrap())
        .collect()
}

#[test]
fn raw_parse_vectors_match() {
    let raw = read_json("raw/parse.json");
    let mut failures = Vec::new();
    for case in raw["cases"].as_array().unwrap() {
        let name = case["name"].as_str().unwrap();
        let doc = Document::from_name(case["document"].as_str().unwrap()).unwrap();
        let bytes = from_hex(case["hex"].as_str().unwrap());
        let expected = case["stage"].as_str();
        match (parse_document(doc, &bytes), expected) {
            (Ok(value), None) => {
                let canonical = String::from_utf8(canonical_json(&value).unwrap()).unwrap();
                if canonical != case["canonical"].as_str().unwrap() {
                    failures.push(format!("{name}: canonical {canonical}"));
                }
            }
            (Ok(_), Some(stage)) => failures.push(format!("{name}: accepted, expected {stage}")),
            (Err(err), None) => failures.push(format!("{name}: rejected: {err}")),
            (Err(err), Some(stage)) if err.stage().as_str() != stage => {
                failures.push(format!("{name}: rejected at {err}, expected {stage}"));
            }
            (Err(_), Some(_)) => {}
        }
    }
    assert!(failures.is_empty(), "{failures:#?}");
}

/// Reference rule for the installation-compliance guard (approved, ADR-0021): every commercial
/// job needs 3 verified photos and a complete checklist; over 500000 cents also an approval.
fn reference_rule(input: &JobBeforeCompleteInput) -> Value {
    let (job, evidence) = (&input.job, &input.evidence);
    if job.kind != JobKind::Commercial {
        return json!({"allowed": true});
    }
    if evidence.verified_photo_refs.len() < 3 {
        return json!({"allowed": false, "reasonCode": "compliance.photos_missing"});
    }
    if !evidence.checklist_complete {
        return json!({"allowed": false, "reasonCode": "compliance.checklist_incomplete"});
    }
    if job.value_cents > 500_000
        && !evidence
            .supervisor_approval
            .as_ref()
            .is_some_and(|approval| approval.approved)
    {
        return json!({"allowed": false, "reasonCode": "compliance.supervisor_approval_missing"});
    }
    json!({"allowed": true})
}

#[test]
fn guard_cases_follow_the_reference_rule() {
    let guards = read_json("guards/installation-compliance.json");
    let cases = guards["cases"].as_object().unwrap();

    // Every job.beforeComplete 1.0.0 envelope fixture has an expected result.
    let envelopes: BTreeSet<String> = expectations("valid")
        .keys()
        .filter(|path| document_of(path) == Document::GuardEnvelope)
        .filter(|path| {
            let envelope = read_json(path);
            envelope["hook"] == guards["hook"] && envelope["hookVersion"] == guards["hookVersion"]
        })
        .cloned()
        .collect();
    assert_eq!(envelopes, cases.keys().cloned().collect::<BTreeSet<_>>());

    // The approval threshold: 499999 and 500000 complete with evidence alone, 500001 does not.
    for value in ["499999", "500000"] {
        assert_eq!(
            cases[format!("valid/guard-envelope/jbc-commercial-{value}-evidence-no-approval.json")
                .as_str()],
            json!({"allowed": true})
        );
    }
    assert_eq!(
        cases["valid/guard-envelope/jbc-commercial-500001-approval-null.json"],
        json!({"allowed": false, "reasonCode": "compliance.supervisor_approval_missing"})
    );
    // Evidence is required at every value, approval or not.
    for value in ["499999", "500000", "500001"] {
        assert_eq!(
            cases[format!("valid/guard-envelope/jbc-commercial-{value}-no-evidence-approved.json")
                .as_str()],
            json!({"allowed": false, "reasonCode": "compliance.photos_missing"})
        );
    }

    for (path, expected) in cases {
        let envelope: GuardEnvelope = decode(&read(path)).unwrap();
        let input = Value::Object(envelope.input);
        validate_value(Document::JobBeforeCompleteInputV1, &input)
            .unwrap_or_else(|err| panic!("{path}: {err}"));
        let input: JobBeforeCompleteInput = decode(&canonical_json(&input).unwrap()).unwrap();
        assert_eq!(&reference_rule(&input), expected, "{path}");
        validate_value(Document::GuardResult, expected).unwrap();
    }
}

/// Every blob size maximum in the schemas is the shared `MAX_BLOB_BYTES`.
#[test]
fn blob_size_maximums_are_max_blob_bytes() {
    let root = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../protocol/schemas");
    let mut seen = 0;
    for name in ["common.schema.json", "artifact-descriptor.schema.json"] {
        let text = std::fs::read_to_string(root.join(name)).unwrap();
        let value: Value = serde_json::from_str(&text).unwrap();
        let mut stack = vec![&value];
        while let Some(node) = stack.pop() {
            match node {
                Value::Object(map) => {
                    if let Some(Value::Object(size)) = map.get("size")
                        && let Some(max) = size.get("maximum")
                    {
                        assert_eq!(
                            max.as_u64(),
                            Some(eachform_protocol::MAX_BLOB_BYTES),
                            "{name}"
                        );
                        seen += 1;
                    }
                    stack.extend(map.values());
                }
                Value::Array(items) => stack.extend(items),
                _ => {}
            }
        }
    }
    assert!(seen >= 2);
}
