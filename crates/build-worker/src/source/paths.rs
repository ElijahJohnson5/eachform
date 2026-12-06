//! The path and layout rules (module docs).

use super::{
    FEATURE_FILE, HOOKS_DIR, MANIFEST_FILE, MAX_DEPTH, MAX_PATH_BYTES, MAX_SEGMENT_BYTES,
    NAVIGATION_DIR, PAGES_DIR, REGIONS_DIR, STORAGE_FILE, UI_DIR,
};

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

/// The layout rules (module docs). `path` already passed [`check_path`].
pub(super) fn check_layout(path: &str) -> Result<(), String> {
    let segments: Vec<&str> = path.split('/').collect();
    let allowed = match segments.as_slice() {
        _ if path.ends_with(".md") => true,
        [FEATURE_FILE | MANIFEST_FILE | STORAGE_FILE] => true,
        [UI_DIR | PAGES_DIR | REGIONS_DIR | NAVIGATION_DIR, name] => name.ends_with(".json"),
        [HOOKS_DIR, .., name] => name.ends_with(".ts"),
        ["tests", "acceptance.json"] => true,
        _ => false,
    };
    if allowed {
        Ok(())
    } else {
        Err(
            "not part of the source layout: feature.json or manifest.json, storage.json, \
             ui/*.json, pages/*.json, regions/*.json, hooks/**/*.ts, tests/acceptance.json \
             and *.md"
                .into(),
        )
    }
}
