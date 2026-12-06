//! Source bundles (phase 3 shared contracts §2): decoding, the layout rules, packing a feature
//! directory and writing the files out for the build container.
//!
//! ```json
//! { "protocol": 1, "feature": "installation-compliance",
//!   "files": { "feature.json": "<base64>", "hooks/before-complete.ts": "<base64>" } }
//! ```
//!
//! **Bundle rules** (every rule is checked before any container starts):
//!
//! - The document is strict I-JSON (no duplicate members), a closed object with exactly
//!   `protocol` (1), `feature` (a protocol `featureId`) and `files`, at most
//!   [`MAX_BUNDLE_JSON_BYTES`] before decoding. File contents are standard base64 with padding.
//! - **Paths** are relative POSIX paths of 1 to [`MAX_DEPTH`] segments, at most
//!   [`MAX_PATH_BYTES`] bytes. Each segment is `[A-Za-z0-9_-]+` runs joined by single dots
//!   (the protocol's `bundlePath` syntax) and at most [`MAX_SEGMENT_BYTES`] bytes, so `.`, `..`,
//!   empty segments, hidden files, absolute paths and backslashes are impossible. Paths must be
//!   unique ignoring ASCII case, and no path may be a directory of another.
//! - **Extensions:** `.json`, `.ts` or `.md` (lower case).
//! - **Limits:** at most [`MAX_FILES`] files, [`MAX_FILE_BYTES`] each and [`MAX_TOTAL_BYTES`]
//!   decoded in total. Every file is UTF-8 text without NUL characters.
//! - **Layout** (where each kind of file may be):
//!
//!   | Path                    | Required        | What                                                     |
//!   | ----------------------- | --------------- | -------------------------------------------------------- |
//!   | `feature.json`          | one of the two  | The manifest template ([`crate::template`])              |
//!   | `manifest.json`         | one of the two  | A declarative bundle's built manifest ([`crate::declared`]) |
//!   | `storage.json`          | no              | Protocol `feature-storage` document                      |
//!   | `ui/<name>.json`        | no              | Protocol `ui-tree` documents (one level, no subfolders)   |
//!   | `pages/<name>.json`     | no              | Page `ui-tree` documents (one level, no subfolders)       |
//!   | `regions/<name>.json`   | no              | Region layout `ui-tree` documents (one level, ADR-0031)   |
//!   | `navigation/<name>.json`| no              | Menu profile `ui-tree` documents (one level, ADR-0041)    |
//!   | `hooks/**/<name>.ts`    | no              | Guard entry points (directly in `hooks/`) and helpers    |
//!   | `tests/acceptance.json` | no              | Acceptance fixtures ([`crate::acceptance`])              |
//!   | `**/<name>.md`          | no              | Documentation; never built or shipped                    |
//!
//!   A bundle has `feature.json` (compiled from the template) or `manifest.json` (declarative:
//!   passed through as built, ADR-0017), never both. Anything else (another JSON file, a `.ts`
//!   file outside `hooks/`, `package.json`, ...) is refused. There is no npm dependency: guards may only import `@eachform/guest` and relative
//!   `.ts` files under `hooks/` (enforced by the guest SDK's bundler in the build container).
//!
//! **Packing a directory** ([`SourceBundle::from_dir`], what `eachform feature push <dir>`
//! should send): the files above, found by walking the directory without following symlinks,
//! skipping hidden entries, `node_modules/`, `dist/`, `*.test.ts` and everything that is not on
//! the layout. Symlinks and special files on the layout are refused rather than skipped.

mod files;
mod paths;

pub use files::write_tree;
pub use paths::{check_path, check_path_syntax, is_feature_id};

use std::collections::{BTreeMap, BTreeSet};
use std::path::Path;

use eachform_protocol::encoding::{base64_decode, base64_encode};
use eachform_protocol::{
    Document, Limits, canonical_json, check_limits, digest_bytes, parse_strict, validate_value,
};
use serde_json::Value;

use crate::diag::Diagnostic;
pub(crate) use files::open_no_follow;
use files::walk;
use paths::check_layout;

/// Most files in a source bundle.
pub const MAX_FILES: usize = 64;
/// Largest decoded file.
pub const MAX_FILE_BYTES: usize = 256 * 1024;
/// Largest decoded total.
pub const MAX_TOTAL_BYTES: usize = 1024 * 1024;
/// Most path segments.
pub const MAX_DEPTH: usize = 4;
/// Longest path.
pub const MAX_PATH_BYTES: usize = 160;
/// Longest path segment.
pub const MAX_SEGMENT_BYTES: usize = 64;
/// Largest source-bundle document before decoding: base64 of [`MAX_TOTAL_BYTES`] plus JSON
/// overhead for [`MAX_FILES`] entries, rounded up.
pub const MAX_BUNDLE_JSON_BYTES: usize = 2 * 1024 * 1024;
/// Deepest JSON nesting of a source bundle (`{ files: { path: "..." } }`).
const MAX_BUNDLE_JSON_DEPTH: usize = 2;

/// The manifest template.
pub const FEATURE_FILE: &str = "feature.json";
/// The built manifest of a declarative bundle (ADR-0017).
pub const MANIFEST_FILE: &str = eachform_protocol::BUILT_MANIFEST_PATH;
/// Directory of page UI trees.
pub const PAGES_DIR: &str = "pages";
/// Directory of region layout UI trees (ADR-0031).
pub const REGIONS_DIR: &str = "regions";
/// Directory of menu profile UI trees (ADR-0041).
pub const NAVIGATION_DIR: &str = "navigation";
/// The feature storage declaration.
pub const STORAGE_FILE: &str = "storage.json";
/// The acceptance fixtures.
pub const ACCEPTANCE_FILE: &str = "tests/acceptance.json";
/// Directory of UI trees.
pub const UI_DIR: &str = "ui";
/// Directory of guard sources.
pub const HOOKS_DIR: &str = "hooks";

/// A decoded source bundle. Construction checks only the document's shape; call
/// [`SourceBundle::check`] for the path, limit and layout rules.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SourceBundle {
    feature: String,
    files: BTreeMap<String, Vec<u8>>,
}

/// The wire form: the protocol's `source-bundle` document.
type Wire = eachform_protocol::SourceBundle;

impl SourceBundle {
    /// A bundle from already-decoded files (no checks; see [`SourceBundle::check`]).
    #[must_use]
    pub fn new(feature: impl Into<String>, files: BTreeMap<String, Vec<u8>>) -> Self {
        Self {
            feature: feature.into(),
            files,
        }
    }

    /// Decodes a source-bundle document.
    ///
    /// # Errors
    ///
    /// A `source.invalid` diagnostic: too large or too deep, not strict JSON, not the closed
    /// shape, a wrong protocol version, a malformed feature id, or a file that is not base64.
    pub fn from_json(bytes: &[u8]) -> Result<Self, Diagnostic> {
        let invalid = |message: String| Diagnostic::error("source.invalid", message);
        check_limits(
            bytes,
            Limits {
                max_bytes: MAX_BUNDLE_JSON_BYTES,
                max_depth: MAX_BUNDLE_JSON_DEPTH,
            },
        )
        .map_err(|e| invalid(format!("source bundle: {e}")))?;
        let value = parse_strict(bytes).map_err(|e| invalid(format!("source bundle: {e}")))?;
        Self::from_value(value)
    }

    /// Decodes an already strictly-parsed source-bundle value (e.g. from a lease response).
    ///
    /// # Errors
    ///
    /// As [`SourceBundle::from_json`], after parsing.
    pub fn from_value(value: Value) -> Result<Self, Diagnostic> {
        let invalid = |message: String| Diagnostic::error("source.invalid", message);
        let wire: Wire =
            serde_json::from_value(value).map_err(|e| invalid(format!("source bundle: {e}")))?;
        if wire.protocol != eachform_protocol::PROTOCOL_VERSION {
            return Err(invalid(format!(
                "source bundle protocol {} is not supported",
                wire.protocol
            )));
        }
        if !is_feature_id(&wire.feature) {
            return Err(invalid(
                "`feature` is not a feature id (kebab-case, at most 64 characters)".into(),
            ));
        }
        if wire.files.len() > MAX_FILES {
            return Err(invalid(format!(
                "{} files, at most {MAX_FILES} are allowed",
                wire.files.len()
            )));
        }
        let mut files = BTreeMap::new();
        for (path, encoded) in wire.files {
            let bytes = base64_decode(&encoded).ok_or_else(|| {
                Diagnostic::error(
                    "source.invalid",
                    "file content is not canonical padded base64",
                )
                .in_file(&path)
            })?;
            files.insert(path, bytes);
        }
        Ok(Self {
            feature: wire.feature,
            files,
        })
    }

    /// Packs a feature directory (see the module docs for which files are taken).
    ///
    /// # Errors
    ///
    /// Diagnostics for unreadable entries, symlinks or special files on the layout, or a
    /// missing or unreadable `feature.json` id. The result still needs [`SourceBundle::check`].
    pub fn from_dir(dir: &Path) -> Result<Self, Vec<Diagnostic>> {
        let mut files = BTreeMap::new();
        let mut errors = Vec::new();
        let mut total = 0usize;
        walk(dir, "", 0, &mut files, &mut errors, &mut total);
        if !errors.is_empty() {
            return Err(errors);
        }
        let feature = files
            .get(FEATURE_FILE)
            .or_else(|| files.get(MANIFEST_FILE))
            .and_then(|bytes| parse_strict(bytes).ok())
            .and_then(|value| value.get("id").and_then(Value::as_str).map(str::to_owned))
            .ok_or_else(|| {
                vec![
                    Diagnostic::error(
                        "source.missing_feature",
                        "feature.json (or a declarative manifest.json) with a string `id` is required",
                    )
                    .in_file(FEATURE_FILE),
                ]
            })?;
        Ok(Self { feature, files })
    }

    /// The feature id the bundle claims.
    #[must_use]
    pub fn feature(&self) -> &str {
        &self.feature
    }

    /// Files by path.
    #[must_use]
    pub fn files(&self) -> &BTreeMap<String, Vec<u8>> {
        &self.files
    }

    /// One file's bytes.
    #[must_use]
    pub fn file(&self, path: &str) -> Option<&[u8]> {
        self.files.get(path).map(Vec::as_slice)
    }

    /// The canonical source-bundle document (RFC 8785, base64 contents).
    ///
    /// # Errors
    ///
    /// Only if canonicalization fails, which a decoded bundle cannot trigger.
    pub fn to_canonical_json(&self) -> Result<Vec<u8>, Diagnostic> {
        let wire = Wire {
            protocol: eachform_protocol::PROTOCOL_VERSION,
            feature: self.feature.clone(),
            files: self
                .files
                .iter()
                .map(|(path, bytes)| (path.clone(), base64_encode(bytes)))
                .collect(),
        };
        canonical_json(&wire).map_err(|e| Diagnostic::error("internal", e.to_string()))
    }

    /// `sourceDigest`: the digest of the canonical source-bundle document.
    ///
    /// # Errors
    ///
    /// See [`SourceBundle::to_canonical_json`].
    pub fn digest(&self) -> Result<String, Diagnostic> {
        Ok(digest_bytes(&self.to_canonical_json()?).as_str().to_owned())
    }

    /// Checks the path, limit and layout rules. Returns every violation found.
    #[must_use]
    pub fn check(&self) -> Vec<Diagnostic> {
        let mut errors = Vec::new();
        if !is_feature_id(&self.feature) {
            errors.push(Diagnostic::error(
                "source.invalid",
                "`feature` is not a feature id (kebab-case, at most 64 characters)",
            ));
        }
        if self.files.len() > MAX_FILES {
            errors.push(Diagnostic::error(
                "source.too_many_files",
                format!(
                    "{} files, at most {MAX_FILES} are allowed",
                    self.files.len()
                ),
            ));
        }
        let total: usize = self.files.values().map(Vec::len).sum();
        if total > MAX_TOTAL_BYTES {
            errors.push(Diagnostic::error(
                "source.too_large",
                format!("{total} bytes in total, at most {MAX_TOTAL_BYTES} are allowed"),
            ));
        }
        let mut folded = BTreeSet::new();
        for (path, bytes) in &self.files {
            if let Err(message) = check_path(path) {
                // The path itself is untrusted: report it sanitized, never use it.
                errors.push(Diagnostic::error("source.path_invalid", message).in_file(path));
                continue;
            }
            if !folded.insert(path.to_ascii_lowercase()) {
                errors.push(
                    Diagnostic::error(
                        "source.path_invalid",
                        "another file has the same path ignoring case",
                    )
                    .in_file(path),
                );
            }
            if let Err(message) = check_layout(path) {
                errors.push(Diagnostic::error("source.unexpected_file", message).in_file(path));
            }
            if bytes.len() > MAX_FILE_BYTES {
                errors.push(
                    Diagnostic::error(
                        "source.file_too_large",
                        format!(
                            "{} bytes, at most {MAX_FILE_BYTES} are allowed",
                            bytes.len()
                        ),
                    )
                    .in_file(path),
                );
            }
            match std::str::from_utf8(bytes) {
                Ok(text) if text.contains('\0') => errors.push(
                    Diagnostic::error("source.not_text", "contains a NUL character").in_file(path),
                ),
                Ok(_) => {}
                Err(_) => errors
                    .push(Diagnostic::error("source.not_text", "is not UTF-8 text").in_file(path)),
            }
        }
        // A path that is also a directory of another path cannot be written out.
        for path in self.files.keys() {
            let prefix = format!("{path}/");
            if self.files.keys().any(|other| other.starts_with(&prefix)) {
                errors.push(
                    Diagnostic::error(
                        "source.path_invalid",
                        "the path is also used as a directory",
                    )
                    .in_file(path),
                );
            }
        }
        match (
            self.files.contains_key(FEATURE_FILE),
            self.files.contains_key(MANIFEST_FILE),
        ) {
            (true, false) | (false, true) => {}
            (false, false) => errors.push(
                Diagnostic::error(
                    "source.missing_feature",
                    "feature.json (or, for a declarative bundle, manifest.json) is required",
                )
                .in_file(FEATURE_FILE),
            ),
            (true, true) => errors.push(
                Diagnostic::error(
                    "source.unexpected_file",
                    "a bundle has feature.json (a template to build) or manifest.json (a declarative bundle), not both",
                )
                .in_file(MANIFEST_FILE),
            ),
        }
        // The worker's rules include the protocol's; this keeps the two from ever disagreeing.
        if errors.is_empty()
            && let Err(error) = self
                .to_canonical_json()
                .and_then(|bytes| {
                    parse_strict(&bytes).map_err(|e| Diagnostic::error("internal", e.to_string()))
                })
                .and_then(|value| {
                    validate_value(Document::SourceBundle, &value)
                        .map_err(|e| Diagnostic::error("source.invalid", e.to_string()))
                })
        {
            errors.push(error);
        }
        errors
    }

    /// Writes every file below `dir` (which must exist and be empty), directories `0755` and
    /// files `0644`, so the unprivileged build user can read them. Only call after
    /// [`SourceBundle::check`] passed: paths are joined as-is.
    ///
    /// # Errors
    ///
    /// The first I/O error, or a path that fails the path rules.
    pub fn write_to(&self, dir: &Path) -> std::io::Result<()> {
        for path in self.files.keys() {
            check_path(path).map_err(std::io::Error::other)?;
        }
        write_tree(dir, &self.files)
    }
}

#[cfg(test)]
mod tests;
