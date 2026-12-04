//! Declarative bundles (ADR-0017): a feature that is only data (UI trees, pages, storage, no
//! logic), already built and digest-pinned, for example by `eachform plan build`.
//!
//! The source bundle carries the built `manifest.json` instead of a `feature.json` template. The
//! worker does not rebuild it: it checks that the manifest is a protocol `feature-manifest` for
//! this feature with no `logic` (nothing to compile), that the bundle holds exactly the files the
//! manifest pins (plus documentation), and then passes the manifest through. The artifact's
//! manifest is the canonical form of these bytes, so its digest is the digest the author's tool
//! printed (`eachform plan build` prints `manifest sha256:…`, the canonical digest), and the
//! runtime's own bundle verification checks every pinned file against it, as for any artifact.

use std::collections::{BTreeMap, BTreeSet};

use eachform_protocol::{
    Document, FeatureManifest, canonical_json, check_limits, decode, digest_bytes, parse_strict,
};
use serde_json::Value;

use crate::diag::Diagnostic;
use crate::source::{HOOKS_DIR, MANIFEST_FILE, SourceBundle};

/// A checked declarative bundle.
#[derive(Debug, Clone)]
pub struct Declared {
    /// The manifest as written (strictly parsed); the artifact's manifest is its canonical form.
    manifest: Value,
    /// Its canonical digest.
    digest: String,
    version: String,
    /// The JSON files the manifest pins, by path.
    files: BTreeSet<String>,
}

impl Declared {
    /// Reads and checks `manifest.json` of `source` (which passed [`SourceBundle::check`]).
    ///
    /// # Errors
    ///
    /// Every problem found, as diagnostics.
    pub fn parse(source: &SourceBundle) -> Result<Self, Vec<Diagnostic>> {
        let error = |message: String| {
            vec![Diagnostic::error("manifest.invalid", message).in_file(MANIFEST_FILE)]
        };
        let bytes = source
            .file(MANIFEST_FILE)
            .ok_or_else(|| error("manifest.json is required".into()))?;
        check_limits(bytes, Document::FeatureManifest.limits())
            .map_err(|e| error(e.to_string()))?;
        let manifest: FeatureManifest = decode(bytes).map_err(|e| error(e.to_string()))?;
        let value = parse_strict(bytes).map_err(|e| error(e.to_string()))?;
        let canonical = canonical_json(&value).map_err(|e| error(e.to_string()))?;

        let mut errors = Vec::new();
        let mut problem = |message: String, file: &str| {
            errors.push(Diagnostic::error("manifest.invalid", message).in_file(file));
        };
        if manifest.id != source.feature() {
            problem(
                format!(
                    "`id` must be the bundle's feature id `{}`",
                    source.feature()
                ),
                MANIFEST_FILE,
            );
        }
        if !manifest.logic.is_empty() {
            problem(
                "a declarative bundle has no `logic`: guards are compiled from a feature.json \
                 template and hooks/*.ts sources"
                    .into(),
                MANIFEST_FILE,
            );
        }
        let mut files = BTreeSet::new();
        let pinned = manifest
            .ui
            .values()
            .chain(manifest.pages.values().map(|page| &page.ui))
            .chain(manifest.storage.iter())
            .chain(manifest.tests.iter());
        for file in pinned {
            if source.file(&file.path).is_none() {
                problem(
                    format!(
                        "`{}` is pinned by the manifest but not in the bundle",
                        file.path
                    ),
                    MANIFEST_FILE,
                );
            }
            files.insert(file.path.clone());
        }
        for path in source.files().keys() {
            let shipped = files.contains(path) || path == MANIFEST_FILE || path.ends_with(".md");
            if path.starts_with(&format!("{HOOKS_DIR}/")) {
                problem(
                    "a declarative bundle has no guard sources".into(),
                    path.as_str(),
                );
            } else if !shipped {
                problem(
                    "not pinned by manifest.json: a declarative bundle holds exactly the files its manifest pins"
                        .into(),
                    path.as_str(),
                );
            }
        }
        if !errors.is_empty() {
            return Err(errors);
        }
        Ok(Self {
            manifest: value,
            digest: digest_bytes(&canonical).as_str().to_owned(),
            version: manifest.version,
            files,
        })
    }

    /// The feature version.
    #[must_use]
    pub fn version(&self) -> &str {
        &self.version
    }

    /// The canonical digest of the manifest as pushed: the artifact's manifest digest.
    #[must_use]
    pub fn digest(&self) -> &str {
        &self.digest
    }

    /// The JSON files the artifact carries besides the manifest, by path.
    #[must_use]
    pub fn json_files(&self) -> Vec<String> {
        self.files.iter().cloned().collect()
    }

    /// The manifest, unchanged.
    #[must_use]
    pub fn manifest(&self) -> &Value {
        &self.manifest
    }
}

/// No guards to compile.
pub(crate) static NO_GUARDS: BTreeMap<String, crate::template::GuardSource> = BTreeMap::new();

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn digest(value: &Value) -> String {
        digest_bytes(&canonical_json(value).unwrap())
            .as_str()
            .to_owned()
    }

    fn page() -> Value {
        json!({ "protocol": 1, "root": { "type": "text", "value": "Hello" } })
    }

    fn manifest(page_digest: &str) -> Value {
        json!({
            "protocol": 1,
            "id": "demo",
            "version": "1.0.0",
            "requires": {
                "slots": {}, "resources": {}, "actions": {}, "hooks": {}, "components": {},
                "pageSurfaces": { "custom.page": "^1.0.0" }
            },
            "permissions": [],
            "ui": {},
            "logic": {},
            "pages": {
                "hello": {
                    "surface": "custom.page", "slug": "hello", "title": "Hello",
                    "ui": { "path": "pages/hello.json", "digest": page_digest }
                }
            }
        })
    }

    fn source(manifest: &Value, extra: &[(&str, Vec<u8>)]) -> SourceBundle {
        let mut files = BTreeMap::new();
        files.insert(
            MANIFEST_FILE.to_owned(),
            serde_json::to_vec_pretty(manifest).unwrap(),
        );
        for (path, bytes) in extra {
            files.insert((*path).to_owned(), bytes.clone());
        }
        SourceBundle::new("demo", files)
    }

    #[test]
    fn a_declarative_manifest_passes_through_with_its_digest() {
        let page = page();
        let manifest = manifest(&digest(&page));
        let src = source(
            &manifest,
            &[
                (
                    "pages/hello.json",
                    serde_json::to_vec_pretty(&page).unwrap(),
                ),
                ("README.md", b"# Demo\n".to_vec()),
            ],
        );
        let declared = Declared::parse(&src).unwrap();
        assert_eq!(declared.version(), "1.0.0");
        assert_eq!(declared.digest(), digest(&manifest));
        assert_eq!(declared.json_files(), ["pages/hello.json"]);
        assert_eq!(declared.manifest(), &manifest);
    }

    #[test]
    fn logic_unpinned_and_missing_files_are_refused() {
        let page = page();
        let mut with_logic = manifest(&digest(&page));
        with_logic["requires"]["hooks"] = json!({ "job.beforeComplete": "^1.0.0" });
        with_logic["logic"] = json!({
            "job.beforeComplete": {
                "path": "hooks/guard.wasm",
                "digest": digest(&json!({}))
            }
        });
        type Case<'a> = (Value, Vec<(&'a str, Vec<u8>)>, &'a str);
        let cases: Vec<Case<'_>> = vec![
            (
                with_logic,
                vec![("pages/hello.json", b"{}".to_vec())],
                "no `logic`",
            ),
            (manifest(&digest(&page)), vec![], "not in the bundle"),
            (
                manifest(&digest(&page)),
                vec![
                    ("pages/hello.json", b"{}".to_vec()),
                    ("pages/extra.json", b"{}".to_vec()),
                ],
                "not pinned",
            ),
            (
                manifest(&digest(&page)),
                vec![
                    ("pages/hello.json", b"{}".to_vec()),
                    ("hooks/guard.ts", b"".to_vec()),
                ],
                "no guard sources",
            ),
            (
                {
                    let mut other = manifest(&digest(&page));
                    other["id"] = json!("other");
                    other
                },
                vec![("pages/hello.json", b"{}".to_vec())],
                "feature id",
            ),
        ];
        for (manifest, extra, expected) in cases {
            let errors = Declared::parse(&source(&manifest, &extra)).unwrap_err();
            let text: Vec<_> = errors.iter().map(|d| d.message.clone()).collect();
            assert!(
                text.iter().any(|m| m.contains(expected)),
                "{expected}: {text:?}"
            );
        }
    }
}
