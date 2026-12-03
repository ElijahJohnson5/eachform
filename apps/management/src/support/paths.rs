/// Whether `path` is a safe relative POSIX path inside a bundle: at most `max_depth` segments,
/// each non-empty, of `[A-Za-z0-9._-]`, not starting with a dot (which also rules out `.` and
/// `..`), and a final segment ending in one of `extensions`.
pub fn is_bundle_path(path: &str, max_depth: usize, extensions: &[&str]) -> bool {
    let segments: Vec<&str> = path.split('/').collect();
    path.len() <= 255
        && segments.len() <= max_depth
        && segments.iter().all(|segment| {
            !segment.is_empty()
                && !segment.starts_with('.')
                && segment
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'-'))
        })
        && extensions.iter().any(|extension| {
            path.strip_suffix(extension)
                .is_some_and(|stem| !stem.is_empty() && !stem.ends_with('/'))
        })
}

#[cfg(test)]
mod tests {
    use super::is_bundle_path;

    const EXTENSIONS: &[&str] = &[".json", ".ts", ".md"];

    #[test]
    fn accepts_relative_paths_with_allowed_extensions() {
        for path in [
            "feature.json",
            "hooks/before-complete.ts",
            "ui/a/b/panel.json",
            "README.md",
        ] {
            assert!(is_bundle_path(path, 4, EXTENSIONS), "{path}");
        }
    }

    #[test]
    fn refuses_traversal_absolute_hidden_and_deep_paths() {
        for path in [
            "../feature.json",
            "/feature.json",
            "hooks/../feature.json",
            "./feature.json",
            "hooks\\x.ts",
            ".hidden.json",
            "a//b.json",
            "a/b/c/d/e.json",
            "hooks/x.js",
            ".json",
            "",
        ] {
            assert!(!is_bundle_path(path, 4, EXTENSIONS), "{path}");
        }
    }
}
