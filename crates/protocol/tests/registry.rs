//! The Rust document registry must match `protocol/documents.json` and embed every schema file.

#![allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)]

use std::collections::BTreeSet;
use std::path::{Path, PathBuf};

use eachform_protocol::{Document, SCHEMA_BASE_URI, embedded_schema_files};
use serde_json::Value;

fn protocol_dir() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../protocol")
}

fn schema_files(dir: &Path, prefix: &str, out: &mut BTreeSet<String>) {
    for entry in std::fs::read_dir(dir).unwrap() {
        let entry = entry.unwrap();
        let name = entry.file_name().into_string().unwrap();
        if entry.file_type().unwrap().is_dir() {
            schema_files(&entry.path(), &format!("{prefix}{name}/"), out);
        } else if name.ends_with(".schema.json") {
            out.insert(format!("{prefix}{name}"));
        }
    }
}

#[test]
fn documents_match_the_shared_registry() {
    let registry: Value =
        serde_json::from_slice(&std::fs::read(protocol_dir().join("documents.json")).unwrap())
            .unwrap();
    let entries = registry["documents"].as_object().unwrap();
    assert_eq!(entries.len(), Document::ALL.len());
    for (name, entry) in entries {
        let doc = Document::from_name(name).unwrap_or_else(|| panic!("unknown document {name}"));
        assert_eq!(entry["schema"], doc.schema_file(), "{name} schema");
        assert_eq!(entry["maxBytes"], doc.limits().max_bytes, "{name} maxBytes");
        assert_eq!(entry["maxDepth"], doc.limits().max_depth, "{name} maxDepth");
    }
}

#[test]
fn every_schema_file_is_embedded_with_a_matching_id() {
    let mut on_disk = BTreeSet::new();
    schema_files(&protocol_dir().join("schemas"), "", &mut on_disk);
    let embedded: BTreeSet<String> = embedded_schema_files()
        .into_iter()
        .map(str::to_owned)
        .collect();
    assert_eq!(embedded, on_disk);
    for path in on_disk {
        let schema: Value = serde_json::from_slice(
            &std::fs::read(protocol_dir().join("schemas").join(&path)).unwrap(),
        )
        .unwrap();
        assert_eq!(schema["$id"], format!("{SCHEMA_BASE_URI}{path}"), "{path}");
        assert_eq!(
            schema["$schema"], "https://json-schema.org/draft/2020-12/schema",
            "{path}"
        );
    }
}
