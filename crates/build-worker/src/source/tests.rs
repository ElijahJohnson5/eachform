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
        ("regions/job-details-main.json", "{}"),
        ("regions/nested/x.json", "{}"),
        ("navigation/app-navigation.json", "{}"),
        ("navigation/nested/x.json", "{}"),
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
            "navigation/nested/x.json",
            "package.json",
            "regions/nested/x.json",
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
