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

use std::collections::{BTreeMap, BTreeSet};
use std::path::Path;

use eachform_protocol::encoding::{base64_decode, base64_encode};
use eachform_protocol::{
    Document, Limits, canonical_json, check_limits, digest_bytes, parse_strict, validate_value,
};
use serde_json::Value;

use crate::diag::Diagnostic;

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

/// Whether `id` is a protocol `featureId`: `^[a-z][a-z0-9]*(-[a-z0-9]+)*$`, at most 64 bytes.
#[must_use]
pub fn is_feature_id(id: &str) -> bool {
    id.len() <= 64
        && id.starts_with(|c: char| c.is_ascii_lowercase())
        && !id.ends_with('-')
        && !id.contains("--")
        && id
            .chars()
            .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '-')
}

/// The path rules (module docs).
///
/// # Errors
///
/// Why the path is refused.
pub fn check_path(path: &str) -> Result<(), String> {
    check_path_syntax(path)?;
    let name = path.rsplit('/').next().unwrap_or_default();
    if ![".json", ".ts", ".md"]
        .iter()
        .any(|extension| name.ends_with(extension))
    {
        return Err("only .json, .ts and .md files are allowed".into());
    }
    Ok(())
}

/// The path rules without the extension rule (also used for artifact paths such as
/// `hooks/<name>.wasm`).
///
/// # Errors
///
/// Why the path is refused.
pub fn check_path_syntax(path: &str) -> Result<(), String> {
    if path.is_empty() {
        return Err("empty path".into());
    }
    if path.len() > MAX_PATH_BYTES {
        return Err(format!("path is longer than {MAX_PATH_BYTES} bytes"));
    }
    if path.starts_with('/') {
        return Err("absolute paths are not allowed".into());
    }
    if path.contains('\\') {
        return Err("backslashes are not allowed in paths".into());
    }
    let segments: Vec<&str> = path.split('/').collect();
    if segments.len() > MAX_DEPTH {
        return Err(format!("more than {MAX_DEPTH} path segments"));
    }
    for segment in &segments {
        if segment.is_empty() {
            return Err("empty path segment".into());
        }
        if *segment == "." || *segment == ".." {
            return Err("`.` and `..` segments are not allowed".into());
        }
        if segment.len() > MAX_SEGMENT_BYTES {
            return Err(format!(
                "a path segment is longer than {MAX_SEGMENT_BYTES} bytes"
            ));
        }
        let plain_runs = segment.split('.').all(|run| {
            !run.is_empty()
                && run
                    .chars()
                    .all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-')
        });
        if !plain_runs {
            return Err(
                "path segments are [A-Za-z0-9_-] runs joined by single dots (no hidden files)"
                    .into(),
            );
        }
    }
    Ok(())
}

/// Writes `files` (paths checked with [`check_path_syntax`]) below the existing, empty `dir`:
/// directories `0755`, files `0644` and created new (never through an existing path).
///
/// # Errors
///
/// The first I/O error, or a path that fails the path rules.
pub fn write_tree(dir: &Path, files: &BTreeMap<String, Vec<u8>>) -> std::io::Result<()> {
    for (path, bytes) in files {
        check_path_syntax(path).map_err(std::io::Error::other)?;
        let target = dir.join(path);
        if let Some(parent) = target.parent() {
            create_dirs(dir, parent)?;
        }
        write_new_file(&target, bytes)?;
    }
    Ok(())
}

/// The layout rules (module docs). `path` already passed [`check_path`].
fn check_layout(path: &str) -> Result<(), String> {
    let segments: Vec<&str> = path.split('/').collect();
    let allowed = match segments.as_slice() {
        _ if path.ends_with(".md") => true,
        [FEATURE_FILE | MANIFEST_FILE | STORAGE_FILE] => true,
        [UI_DIR | PAGES_DIR, name] => name.ends_with(".json"),
        [HOOKS_DIR, .., name] => name.ends_with(".ts"),
        ["tests", "acceptance.json"] => true,
        _ => false,
    };
    if allowed {
        Ok(())
    } else {
        Err(
            "not part of the source layout: feature.json or manifest.json, storage.json, \
             ui/*.json, pages/*.json, hooks/**/*.ts, tests/acceptance.json and *.md"
                .into(),
        )
    }
}

/// Whether the directory packer takes `path` (after the skip rules).
fn packable(path: &str) -> bool {
    check_path(path).is_ok() && check_layout(path).is_ok()
}

fn walk(
    root: &Path,
    prefix: &str,
    depth: usize,
    files: &mut BTreeMap<String, Vec<u8>>,
    errors: &mut Vec<Diagnostic>,
    total: &mut usize,
) {
    let dir = if prefix.is_empty() {
        root.to_path_buf()
    } else {
        root.join(prefix)
    };
    let entries = match std::fs::read_dir(&dir) {
        Ok(entries) => entries,
        Err(e) => {
            errors.push(Diagnostic::error(
                "source.unreadable",
                format!("cannot read directory `{prefix}`: {}", e.kind()),
            ));
            return;
        }
    };
    let mut names: Vec<_> = entries.filter_map(Result::ok).collect();
    names.sort_by_key(std::fs::DirEntry::file_name);
    for entry in names {
        let Some(name) = entry.file_name().to_str().map(str::to_owned) else {
            continue;
        };
        if name.starts_with('.') || name == "node_modules" || name == "dist" {
            continue;
        }
        let path = if prefix.is_empty() {
            name.clone()
        } else {
            format!("{prefix}/{name}")
        };
        let Ok(kind) = entry.file_type() else {
            continue;
        };
        if kind.is_dir() {
            if depth + 1 < MAX_DEPTH {
                walk(root, &path, depth + 1, files, errors, total);
            }
            continue;
        }
        if name.ends_with(".test.ts") || !packable(&path) {
            continue;
        }
        if !kind.is_file() {
            errors.push(
                Diagnostic::error(
                    "source.not_regular_file",
                    "symlinks and special files are not packed",
                )
                .in_file(&path),
            );
            continue;
        }
        if files.len() >= MAX_FILES || *total > MAX_TOTAL_BYTES {
            errors.push(Diagnostic::error(
                "source.too_large",
                format!("more than {MAX_FILES} files or {MAX_TOTAL_BYTES} bytes to pack"),
            ));
            return;
        }
        match read_capped(&root.join(&path), MAX_FILE_BYTES) {
            Ok(bytes) => {
                *total += bytes.len();
                files.insert(path, bytes);
            }
            Err(message) => {
                errors.push(Diagnostic::error("source.unreadable", message).in_file(&path));
            }
        }
    }
}

/// Reads a regular file without following a final symlink, at most `max` bytes.
fn read_capped(path: &Path, max: usize) -> Result<Vec<u8>, String> {
    use std::io::Read as _;
    let file = open_no_follow(path).map_err(|e| format!("cannot open: {}", e.kind()))?;
    let metadata = file
        .metadata()
        .map_err(|e| format!("cannot stat: {}", e.kind()))?;
    if !metadata.is_file() {
        return Err("not a regular file".into());
    }
    let mut bytes = Vec::new();
    file.take(max as u64 + 1)
        .read_to_end(&mut bytes)
        .map_err(|e| format!("cannot read: {}", e.kind()))?;
    if bytes.len() > max {
        return Err(format!("larger than {max} bytes"));
    }
    Ok(bytes)
}

/// Opens `path` read-only without following a final symlink and without blocking on FIFOs.
#[cfg(unix)]
pub(crate) fn open_no_follow(path: &Path) -> std::io::Result<std::fs::File> {
    use rustix::fs::{Mode, OFlags};
    let flags =
        OFlags::RDONLY | OFlags::NOFOLLOW | OFlags::NONBLOCK | OFlags::CLOEXEC | OFlags::NOCTTY;
    Ok(std::fs::File::from(rustix::fs::open(
        path,
        flags,
        Mode::empty(),
    )?))
}

#[cfg(not(unix))]
pub(crate) fn open_no_follow(path: &Path) -> std::io::Result<std::fs::File> {
    std::fs::File::open(path)
}

/// Creates `dir` and its parents below `root`, each `0755`.
fn create_dirs(root: &Path, dir: &Path) -> std::io::Result<()> {
    let mut builder = std::fs::DirBuilder::new();
    builder.recursive(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::DirBuilderExt as _;
        builder.mode(0o755);
    }
    if !dir.starts_with(root) {
        return Err(std::io::Error::other("directory outside the source root"));
    }
    builder.create(dir)
}

/// Creates a new file (never through an existing path or symlink), mode `0644`.
fn write_new_file(path: &Path, bytes: &[u8]) -> std::io::Result<()> {
    use std::io::Write as _;
    let mut options = std::fs::OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt as _;
        options.mode(0o644);
    }
    let mut file = options.open(path)?;
    file.write_all(bytes)?;
    file.sync_all()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn bundle(files: &[(&str, &str)]) -> SourceBundle {
        SourceBundle::new(
            "demo",
            files
                .iter()
                .map(|(path, text)| ((*path).to_owned(), text.as_bytes().to_vec()))
                .collect(),
        )
    }

    fn codes(diagnostics: &[Diagnostic]) -> Vec<&str> {
        diagnostics.iter().map(|d| d.code.as_str()).collect()
    }

    #[test]
    fn invalid_paths_are_refused() {
        for path in [
            "",
            "/etc/passwd",
            "../x.ts",
            "hooks/../x.ts",
            "./feature.json",
            "hooks//a.ts",
            "hooks\\a.ts",
            ".hidden.json",
            "hooks/.a.ts",
            "a/b/c/d/e.ts",
            "hooks/a..ts",
            "hooks/a b.ts",
            "hooks/a.js",
            "hooks/a.TS",
            "hooks/ä.ts",
            "hooks/a.ts\0",
        ] {
            assert!(check_path(path).is_err(), "{path:?}");
        }
        for path in [
            "feature.json",
            "hooks/a.ts",
            "hooks/lib/x.d.ts",
            "ui/p-1.json",
            "README.md",
        ] {
            assert!(check_path(path).is_ok(), "{path}");
        }
    }

    #[test]
    fn layout_is_enforced() {
        let source = bundle(&[
            ("feature.json", "{}"),
            ("package.json", "{}"),
            ("ui/nested/x.json", "{}"),
            ("scripts/x.ts", ""),
            ("hooks/a.json", "{}"),
            ("tests/other.json", "{}"),
            ("hooks/ok.ts", ""),
            ("docs/notes.md", ""),
        ]);
        let errors = source.check();
        let unexpected: Vec<_> = errors
            .iter()
            .filter(|d| d.code == "source.unexpected_file")
            .filter_map(|d| d.file.as_deref())
            .collect();
        assert_eq!(
            unexpected,
            [
                "hooks/a.json",
                "package.json",
                "scripts/x.ts",
                "tests/other.json",
                "ui/nested/x.json"
            ]
        );
    }

    #[test]
    fn declarative_bundles_have_manifest_json_and_pages() {
        let source = bundle(&[
            ("manifest.json", "{}"),
            ("pages/list.json", "{}"),
            ("pages/nested/x.json", "{}"),
            ("storage.json", "{}"),
        ]);
        let errors = source.check();
        let files: Vec<_> = errors.iter().filter_map(|d| d.file.as_deref()).collect();
        assert_eq!(files, ["pages/nested/x.json"], "{errors:?}");

        let both = bundle(&[("manifest.json", "{}"), ("feature.json", "{}")]).check();
        assert_eq!(codes(&both), ["source.unexpected_file"]);
        let neither = bundle(&[("storage.json", "{}")]).check();
        assert_eq!(codes(&neither), ["source.missing_feature"]);
    }

    #[test]
    fn limits_case_collisions_and_text_are_enforced() {
        let mut files = BTreeMap::new();
        files.insert("feature.json".to_owned(), b"{}".to_vec());
        files.insert("Feature.json".to_owned(), b"{}".to_vec());
        files.insert("hooks/big.ts".to_owned(), vec![b'x'; MAX_FILE_BYTES + 1]);
        files.insert("hooks/bin.ts".to_owned(), vec![0xff, 0xfe]);
        files.insert("hooks/nul.ts".to_owned(), b"a\0b".to_vec());
        let errors = SourceBundle::new("demo", files).check();
        let found = codes(&errors);
        for code in [
            "source.file_too_large",
            "source.not_text",
            "source.path_invalid",
        ] {
            assert!(found.contains(&code), "{code}: {found:?}");
        }

        let many: BTreeMap<_, _> = (0..=MAX_FILES)
            .map(|i| (format!("hooks/f{i}.ts"), Vec::new()))
            .collect();
        assert!(codes(&SourceBundle::new("demo", many).check()).contains(&"source.too_many_files"));

        let big: BTreeMap<_, _> = (0..5)
            .map(|i| (format!("hooks/f{i}.ts"), vec![b'x'; MAX_FILE_BYTES]))
            .collect();
        assert!(codes(&SourceBundle::new("demo", big).check()).contains(&"source.too_large"));

        let missing = bundle(&[("hooks/a.ts", "")]).check();
        assert!(codes(&missing).contains(&"source.missing_feature"));

        let dir_conflict = bundle(&[
            ("feature.json", "{}"),
            ("hooks/a.ts", ""),
            ("hooks/a.ts/b.ts", ""),
        ]);
        assert!(codes(&dir_conflict.check()).contains(&"source.path_invalid"));
    }

    #[test]
    fn documents_decode_strictly() {
        let ok = br#"{"protocol":1,"feature":"demo","files":{"feature.json":"e30="}}"#;
        let source = SourceBundle::from_json(ok).unwrap();
        assert_eq!(source.file("feature.json"), Some(&b"{}"[..]));
        for bad in [
            &br#"{"protocol":1,"feature":"demo","files":{},"extra":1}"#[..],
            br#"{"protocol":2,"feature":"demo","files":{}}"#,
            br#"{"protocol":1,"feature":"Demo","files":{}}"#,
            br#"{"protocol":1,"feature":"demo","files":{"a.ts":"!!"}}"#,
            br#"{"protocol":1,"feature":"demo","feature":"x","files":{}}"#,
            br#"{"protocol":1,"feature":"demo","files":{"a.ts":{"x":"y"}}}"#,
        ] {
            assert!(
                SourceBundle::from_json(bad).is_err(),
                "{}",
                String::from_utf8_lossy(bad)
            );
        }
        // Canonical form and digest are stable.
        let again = SourceBundle::from_json(&source.to_canonical_json().unwrap()).unwrap();
        assert_eq!(again.digest().unwrap(), source.digest().unwrap());
    }

    #[cfg(unix)]
    #[test]
    fn directories_are_packed_by_the_layout() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        for (path, text) in [
            ("feature.json", r#"{"id":"demo"}"#),
            ("package.json", "{}"),
            ("README.md", "# demo"),
            ("hooks/a.ts", "export {}"),
            ("hooks/a.test.ts", "test"),
            ("hooks/dist/a.d.ts", ""),
            ("node_modules/x/index.ts", ""),
            (".secret.json", "{}"),
            ("ui/p.json", "{}"),
        ] {
            let target = root.join(path);
            std::fs::create_dir_all(target.parent().unwrap()).unwrap();
            std::fs::write(target, text).unwrap();
        }
        let source = SourceBundle::from_dir(root).unwrap();
        assert_eq!(source.feature(), "demo");
        let paths: Vec<_> = source.files().keys().map(String::as_str).collect();
        assert_eq!(
            paths,
            ["README.md", "feature.json", "hooks/a.ts", "ui/p.json"]
        );

        std::os::unix::fs::symlink("/etc/passwd", root.join("storage.json")).unwrap();
        let errors = SourceBundle::from_dir(root).unwrap_err();
        assert_eq!(codes(&errors), ["source.not_regular_file"]);
    }

    #[cfg(unix)]
    #[test]
    fn bundles_are_written_with_fresh_files_only() {
        let dir = tempfile::tempdir().unwrap();
        let source = bundle(&[("feature.json", "{}"), ("hooks/lib/a.ts", "x")]);
        source.write_to(dir.path()).unwrap();
        assert_eq!(
            std::fs::read(dir.path().join("hooks/lib/a.ts")).unwrap(),
            b"x"
        );
        // Writing again fails instead of overwriting (create_new).
        assert!(source.write_to(dir.path()).is_err());
    }
}
