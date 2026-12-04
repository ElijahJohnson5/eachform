//! `installation_index_for` against the shared vectors in
//! `protocol/fixtures/installations/index-for.json` (also asserted by
//! `packages/protocol/src/installations.test.ts`), and the Phase 1/2 health type.

#![allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)]

use std::collections::BTreeMap;
use std::path::PathBuf;

use eachform_protocol::{
    FeatureManifest, IndexError, InstallationIndex, InstallationSnapshot, RuntimeHealth,
    canonical_json, decode, installation_index_for,
};
use serde_json::Value;

fn fixtures_dir() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../protocol/fixtures")
}

fn typed<T: eachform_protocol::WireDocument>(value: &Value) -> T {
    decode(&canonical_json(value).unwrap()).unwrap_or_else(|err| panic!("{err}: {value}"))
}

#[test]
fn index_for_vectors_match() {
    let bytes = std::fs::read(fixtures_dir().join("installations/index-for.json")).unwrap();
    let vectors: Value = serde_json::from_slice(&bytes).unwrap();
    for case in vectors["cases"].as_array().unwrap() {
        let snapshot: InstallationSnapshot = typed(&case["snapshot"]);
        let manifests: BTreeMap<String, FeatureManifest> = case["manifests"]
            .as_object()
            .unwrap()
            .iter()
            .map(|(digest, manifest)| (digest.clone(), typed(manifest)))
            .collect();
        let expected: InstallationIndex = typed(&case["expected"]);
        let index = installation_index_for(&snapshot, &manifests).unwrap();
        assert_eq!(index, expected, "{}", case["name"]);
        assert!(!index.has_guard("tenant-c", "job.beforeComplete"));
    }
}

#[test]
fn index_for_needs_every_manifest() {
    let bytes = std::fs::read(fixtures_dir().join("installations/index-for.json")).unwrap();
    let vectors: Value = serde_json::from_slice(&bytes).unwrap();
    let snapshot: InstallationSnapshot = typed(&vectors["cases"][0]["snapshot"]);
    let err = installation_index_for(&snapshot, &BTreeMap::new()).unwrap_err();
    assert!(matches!(err, IndexError::MissingManifest { .. }), "{err}");
}

#[test]
fn the_phase_1_health_type_still_decodes_phase_1_health() {
    for name in ["known.json", "unknown.json", "known-generation-0.json"] {
        let bytes = std::fs::read(fixtures_dir().join("valid/runtime-health").join(name)).unwrap();
        decode::<RuntimeHealth>(&bytes).unwrap();
    }
}
