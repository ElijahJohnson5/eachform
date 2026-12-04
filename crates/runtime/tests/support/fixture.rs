//! A temporary, writable copy of the fixture installation.

use std::path::{Path, PathBuf};

use eachform_protocol::digest_bytes;
use serde_json::Value;

use super::{BUNDLE, reference_guard};

/// A temporary, writable copy of the fixture installation.
pub struct Fixture {
    dir: tempfile::TempDir,
}

impl Fixture {
    /// Copies `tests/fixtures/local`, adds the compiled guard and fixes the manifest digests.
    #[must_use]
    pub fn new() -> Self {
        let dir = tempfile::tempdir().unwrap();
        let source = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures/local");
        copy_dir(&source, dir.path());
        let fixture = Self { dir };
        fixture.write(
            &format!("{BUNDLE}/hooks/before-complete.wasm"),
            &reference_guard(),
        );
        fixture.refresh_digests();
        fixture
    }

    /// The config directory.
    #[must_use]
    pub fn root(&self) -> &Path {
        self.dir.path()
    }

    /// The config file.
    #[must_use]
    pub fn config_path(&self) -> PathBuf {
        self.root().join("eachform.local.json")
    }

    /// Writes a file relative to the config directory, creating directories.
    pub fn write(&self, relative: &str, bytes: &[u8]) {
        let path = self.root().join(relative);
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(path, bytes).unwrap();
    }

    /// Reads a JSON file relative to the config directory.
    #[must_use]
    pub fn json(&self, relative: &str) -> Value {
        serde_json::from_slice(&std::fs::read(self.root().join(relative)).unwrap()).unwrap()
    }

    /// Writes a JSON file relative to the config directory.
    pub fn write_json(&self, relative: &str, value: &Value) {
        self.write(relative, &serde_json::to_vec_pretty(value).unwrap());
    }

    /// Edits a JSON file in place.
    pub fn edit_json(&self, relative: &str, edit: impl FnOnce(&mut Value)) {
        let mut value = self.json(relative);
        edit(&mut value);
        self.write_json(relative, &value);
    }

    /// Sets every manifest file digest to the sha256 of the file's current bytes.
    pub fn refresh_digests(&self) {
        let manifest_path = format!("{BUNDLE}/manifest.json");
        let mut manifest = self.json(&manifest_path);
        let digest = |entry: &mut Value| {
            let path = entry["path"].as_str().unwrap().to_owned();
            let bytes = std::fs::read(self.root().join(BUNDLE).join(path)).unwrap();
            entry["digest"] = Value::String(digest_bytes(&bytes).as_str().to_owned());
        };
        for section in ["ui", "logic"] {
            manifest[section]
                .as_object_mut()
                .unwrap()
                .values_mut()
                .for_each(digest);
        }
        for single in ["storage", "tests"] {
            if let Some(entry) = manifest.get_mut(single) {
                digest(entry);
            }
        }
        if let Some(pages) = manifest.get_mut("pages").and_then(Value::as_object_mut) {
            for page in pages.values_mut() {
                digest(&mut page["ui"]);
            }
        }
        self.write_json(&manifest_path, &manifest);
    }

    /// A copy of the static `tests/fixtures/phase2-local` installation, unchanged (its digests and
    /// config pins are the committed ones): a guard-less Phase 2 bundle for tenant A (all
    /// grants) and tenant D (`jobs.read` only); the e2e tests run the binary against it.
    #[must_use]
    pub fn phase2_local() -> Self {
        let dir = tempfile::tempdir().unwrap();
        let source = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures/phase2-local");
        copy_dir(&source, dir.path());
        Self { dir }
    }

    /// The fixture with a Phase 2 bundle (`tests/fixtures/phase2`): the `inspections` collection,
    /// an inspection form that saves to it and calls `jobs.recordInspection`, and a button for
    /// the same action. Tenant A is granted `jobs.read`, `inspections.write` and the
    /// `inspections` collection; tenant D only `jobs.read` and the collection; tenant C nothing;
    /// tenant B has no installation.
    #[must_use]
    pub fn phase2() -> Self {
        let fixture = Self::new();
        let source = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures/phase2");
        for (from, to) in [
            ("storage.json", "storage.json"),
            ("inspection-panel.json", "ui/inspection-panel.json"),
        ] {
            fixture.write(
                &format!("{BUNDLE}/{to}"),
                &std::fs::read(source.join(from)).unwrap(),
            );
        }
        fixture.edit_json("contract.json", |contract| {
            contract["actions"]["jobs.recordInspection"] = serde_json::json!({
                "version": "1.0.0",
                "description": "Record a verified inspection checklist completion.",
                "input": "RecordInspectionInput",
                "output": "RecordInspectionOutput",
                "permissions": ["inspections.write"]
            });
            contract["schemas"]["RecordInspectionInput"] = serde_json::json!({
                "type": "object",
                "additionalProperties": false,
                "required": ["jobId", "complete"],
                "properties": {
                    "jobId": { "type": "string", "minLength": 1, "maxLength": 128 },
                    "complete": { "type": "boolean" }
                }
            });
            contract["schemas"]["RecordInspectionOutput"] = serde_json::json!({
                "type": "object",
                "additionalProperties": false,
                "required": ["recorded"],
                "properties": { "recorded": { "type": "boolean" } }
            });
        });
        fixture.edit_json(&format!("{BUNDLE}/manifest.json"), |manifest| {
            manifest["permissions"] = serde_json::json!(["jobs.read", "inspections.write"]);
            manifest["requires"]["actions"] =
                serde_json::json!({ "jobs.recordInspection": "^1.0.0" });
            manifest["storage"] = serde_json::json!({ "path": "storage.json", "digest": "" });
        });
        fixture.edit_json("eachform.local.json", |config| {
            config["installations"] = serde_json::json!([
                { "tenantId": "tenant-a", "feature": "installation-compliance", "grants": ["jobs.read", "inspections.write"], "collections": ["inspections"] },
                { "tenantId": "tenant-c", "feature": "installation-compliance", "grants": [] },
                { "tenantId": "tenant-d", "feature": "installation-compliance", "grants": ["jobs.read"], "collections": ["inspections"] }
            ]);
        });
        fixture.refresh_digests();
        fixture
    }
}

fn copy_dir(from: &Path, to: &Path) {
    std::fs::create_dir_all(to).unwrap();
    for entry in std::fs::read_dir(from).unwrap() {
        let entry = entry.unwrap();
        let target = to.join(entry.file_name());
        if entry.file_type().unwrap().is_dir() {
            copy_dir(&entry.path(), &target);
        } else {
            std::fs::copy(entry.path(), target).unwrap();
        }
    }
}
