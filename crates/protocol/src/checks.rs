//! Semantic checks for the Phase 3 documents. Run only on schema-valid values; mirrored in
//! `packages/protocol/src/checks.ts`. Errors are plain messages; [`crate::check_semantics`] wraps
//! them as [`crate::Stage::Semantic`].

use std::collections::BTreeSet;

use serde_json::{Map, Value};

use crate::encoding::base64_decode;

/// Largest decoded source file.
pub const MAX_SOURCE_FILE_BYTES: usize = 256 * 1024;
/// Largest decoded source bundle (all files).
pub const MAX_SOURCE_BUNDLE_BYTES: usize = 1024 * 1024;
/// Most path segments of a source or artifact file.
pub const MAX_PATH_SEGMENTS: usize = 4;
/// The source file every bundle has: the manifest template.
pub const SOURCE_MANIFEST_PATH: &str = "feature.json";

pub(crate) type Check = Result<(), String>;

pub(crate) fn str_of<'a>(value: &'a Value, key: &str) -> &'a str {
    value.get(key).and_then(Value::as_str).unwrap_or("")
}

pub(crate) fn array_of<'a>(value: &'a Value, key: &str) -> &'a [Value] {
    value
        .get(key)
        .and_then(Value::as_array)
        .map_or(&[], Vec::as_slice)
}

fn object_of<'a>(value: &'a Value, key: &str) -> Option<&'a Map<String, Value>> {
    value.get(key).and_then(Value::as_object)
}

/// A number member as a double, so `1` and `1.0` compare equal as in ECMAScript.
pub(crate) fn number_of(value: &Value, key: &str) -> Option<f64> {
    value.get(key).and_then(Value::as_f64)
}

/// Checks a set of relative file paths: at most [`MAX_PATH_SEGMENTS`] segments, no two equal
/// after ASCII lower-casing (they would collide on a case-insensitive file system), and no path
/// that is also a directory of another path (`a.json` and `a.json/b.ts`).
pub(crate) fn check_paths<'a>(paths: impl Iterator<Item = &'a String>) -> Check {
    let mut folded = BTreeSet::new();
    let mut files = BTreeSet::new();
    let mut directories = BTreeSet::new();
    for path in paths {
        if path.split('/').count() > MAX_PATH_SEGMENTS {
            return Err(format!(
                "path `{path}` has more than {MAX_PATH_SEGMENTS} segments"
            ));
        }
        let lower = path.to_ascii_lowercase();
        if !folded.insert(lower.clone()) {
            return Err(format!("path `{path}` differs from another only in case"));
        }
        let segments: Vec<&str> = lower.split('/').collect();
        for end in 1..segments.len() {
            directories.insert(segments[..end].join("/"));
        }
        files.insert(lower);
    }
    match files.intersection(&directories).next() {
        Some(path) => Err(format!("`{path}` is both a file and a directory")),
        None => Ok(()),
    }
}

/// Checks a schema-valid `source-bundle`.
pub(crate) fn check_source_bundle(bundle: &Value) -> Check {
    let Some(files) = object_of(bundle, "files") else {
        return Err("missing object `files`".to_owned());
    };
    check_paths(files.keys())?;
    if !files.contains_key(SOURCE_MANIFEST_PATH) {
        return Err(format!("the bundle has no `{SOURCE_MANIFEST_PATH}`"));
    }
    let mut total = 0_usize;
    for (path, text) in files {
        let bytes = base64_decode(text.as_str().unwrap_or(""))
            .ok_or_else(|| format!("files.{path} is not canonical padded base64"))?;
        if bytes.len() > MAX_SOURCE_FILE_BYTES {
            return Err(format!(
                "files.{path} is larger than {MAX_SOURCE_FILE_BYTES} bytes"
            ));
        }
        if std::str::from_utf8(&bytes).is_err() {
            return Err(format!("files.{path} is not UTF-8 text"));
        }
        total += bytes.len();
    }
    if total > MAX_SOURCE_BUNDLE_BYTES {
        return Err(format!(
            "the files are larger than {MAX_SOURCE_BUNDLE_BYTES} bytes in total"
        ));
    }
    Ok(())
}

/// Checks a schema-valid `artifact-descriptor`.
pub(crate) fn check_artifact_descriptor(descriptor: &Value) -> Check {
    let Some(files) = object_of(descriptor, "files") else {
        return Err("missing object `files`".to_owned());
    };
    check_paths(files.keys())?;
    let manifest = descriptor.get("manifest").unwrap_or(&Value::Null);
    let path = str_of(manifest, "path");
    let Some(file) = files.get(path) else {
        return Err(format!("manifest.path `{path}` is not in files"));
    };
    if str_of(file, "digest") != str_of(manifest, "digest")
        || number_of(file, "size") != number_of(manifest, "size")
    {
        return Err(format!(
            "manifest does not match files.{path} (digest and size)"
        ));
    }
    Ok(())
}

/// Checks a schema-valid `build-report`: a succeeded build has no failed stage, no failed test
/// and no error diagnostic.
pub(crate) fn check_build_report(report: &Value) -> Check {
    if str_of(report, "outcome") != "succeeded" {
        return Ok(());
    }
    if array_of(report, "stages")
        .iter()
        .any(|stage| str_of(stage, "outcome") == "failed")
    {
        return Err("a succeeded build has a failed stage".to_owned());
    }
    if array_of(report, "tests")
        .iter()
        .any(|test| str_of(test, "outcome") == "failed")
    {
        return Err("a succeeded build has a failed test".to_owned());
    }
    if array_of(report, "diagnostics")
        .iter()
        .any(|diagnostic| str_of(diagnostic, "severity") == "error")
    {
        return Err("a succeeded build has an error diagnostic".to_owned());
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;
    use crate::encoding::base64_encode;

    fn bundle(files: &[(&str, usize)]) -> Value {
        let mut map = Map::new();
        map.insert("feature.json".to_owned(), json!(base64_encode(b"{}")));
        for (path, size) in files {
            map.insert((*path).to_owned(), json!(base64_encode(&vec![b'a'; *size])));
        }
        json!({"protocol": 1, "feature": "big", "files": map})
    }

    #[test]
    fn source_files_are_at_most_256_kib() {
        assert!(check_source_bundle(&bundle(&[("a.ts", MAX_SOURCE_FILE_BYTES)])).is_ok());
        assert!(check_source_bundle(&bundle(&[("a.ts", MAX_SOURCE_FILE_BYTES + 1)])).is_err());
    }

    #[test]
    fn source_bundles_are_at_most_1_mib() {
        let quarter = MAX_SOURCE_BUNDLE_BYTES / 4;
        let at = [
            ("a.ts", quarter),
            ("b.ts", quarter),
            ("c.ts", quarter),
            ("d.ts", quarter - 2),
        ];
        assert!(check_source_bundle(&bundle(&at)).is_ok());
        let over = [
            ("a.ts", quarter),
            ("b.ts", quarter),
            ("c.ts", quarter),
            ("d.ts", quarter - 1),
        ];
        assert!(check_source_bundle(&bundle(&over)).is_err());
    }

    #[test]
    fn paths_conflict_case_insensitively_and_as_directories() {
        let paths = |list: &[&str]| list.iter().map(|p| (*p).to_owned()).collect::<Vec<_>>();
        assert!(check_paths(paths(&["a/b.ts", "a/c.ts", "b.ts"]).iter()).is_ok());
        assert!(check_paths(paths(&["A/b.ts", "a/B.ts"]).iter()).is_err());
        assert!(check_paths(paths(&["a.json/b.ts", "A.JSON"]).iter()).is_err());
        assert!(check_paths(paths(&["a/b/c/d.ts"]).iter()).is_ok());
        assert!(check_paths(paths(&["a/b/c/d/e.ts"]).iter()).is_err());
    }
}
