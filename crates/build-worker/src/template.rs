//! The manifest template (`feature.json`): the authoring form of a protocol `feature-manifest`.
//!
//! It has every member of a `feature-manifest` (`protocol`, `id`, `version`, `description`,
//! `requires`, `permissions`), but the file members name **source** files instead of digest-pinned
//! artifact files:
//!
//! | Member    | Template value                                | Built manifest value                         |
//! | --------- | --------------------------------------------- | -------------------------------------------- |
//! | `ui`      | slot → `ui/`, `regions/` or `navigation/<name>.json` | slot → `{ path, digest }`             |
//! | `logic`   | hook → `hooks/<name>.ts` (directly in hooks/) | hook → `{ path: "hooks/<name>.wasm", digest }` |
//! | `storage` | `"storage.json"` (optional)                   | `{ path: "storage.json", digest }`           |
//! | `tests`   | `"tests/acceptance.json"` (optional)          | `{ path: "tests/acceptance.json", digest }`  |
//! | `pages`   | id → page, `ui` pinned `{ path: "pages/<name>.json", digest }` (optional) | unchanged |
//!
//! `pages` (ADR-0026) are the declared pages of a plan with pages and guards, exactly as the plan's
//! page lowering wrote them: already pinned by digest, passed through like a declarative bundle's
//! (ADR-0017), and checked by the runtime's verification against the page files the bundle ships.
//!
//! A `ui` tree in `regions/` is a region layout (ADR-0031), as a plan with a layout and guards
//! lowers it; whether its slot is a replaceable region is the runtime verification's to check,
//! like everything else about the tree. A `ui` tree in `navigation/` is a menu profile
//! (ADR-0041), likewise checked by the runtime's verification.
//!
//! `tests` is filled in whenever the bundle has `tests/acceptance.json`, whether or not the
//! template names it. Everything else is checked by the protocol's `feature-manifest` schema and
//! semantic rules on the built manifest (closed object, `ui` keys in `requires.slots`, `logic`
//! keys in `requires.hooks`, ...) and then against the contract by the runtime's own bundle
//! verification.

use std::collections::BTreeMap;

use eachform_protocol::{Document, check_limits, parse_strict, validate_value};
use serde_json::{Map, Value, json};

use crate::diag::Diagnostic;
use crate::source::{
    ACCEPTANCE_FILE, FEATURE_FILE, HOOKS_DIR, NAVIGATION_DIR, PAGES_DIR, REGIONS_DIR, STORAGE_FILE,
    SourceBundle, UI_DIR,
};

/// A digest that pins nothing, for checking a manifest before its files exist.
pub const PLACEHOLDER_DIGEST: &str =
    "sha256:0000000000000000000000000000000000000000000000000000000000000000";

/// A guard to compile.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct GuardSource {
    /// Source path, e.g. `hooks/before-complete.ts`.
    pub source: String,
    /// Artifact path of the module, e.g. `hooks/before-complete.wasm`.
    pub module: String,
}

/// A checked manifest template.
#[derive(Debug, Clone)]
pub struct Template {
    /// The template without its file members.
    base: Map<String, Value>,
    /// Slot → UI tree path (same path in the source and the artifact).
    ui: BTreeMap<String, String>,
    /// Hook → guard.
    logic: BTreeMap<String, GuardSource>,
    /// Whether the feature has `storage.json`.
    storage: bool,
    /// Whether the bundle has `tests/acceptance.json`.
    tests: bool,
    /// The page trees the template's `pages` pin (same path in the source and the artifact).
    pages: Vec<String>,
}

/// The digests of the artifact files a manifest pins, by artifact path.
pub type FileDigests = BTreeMap<String, String>;

impl Template {
    /// Reads and checks `feature.json` of `source` (which passed [`SourceBundle::check`]).
    ///
    /// # Errors
    ///
    /// Every problem found, as diagnostics on `feature.json`.
    pub fn parse(source: &SourceBundle) -> Result<Self, Vec<Diagnostic>> {
        let error = |message: String| {
            vec![Diagnostic::error("manifest.invalid", message).in_file(FEATURE_FILE)]
        };
        let bytes = source
            .file(FEATURE_FILE)
            .ok_or_else(|| error("feature.json is required".into()))?;
        check_limits(bytes, Document::FeatureManifest.limits())
            .map_err(|e| error(e.to_string()))?;
        let Value::Object(mut base) = parse_strict(bytes).map_err(|e| error(e.to_string()))? else {
            return Err(error("feature.json must be a JSON object".into()));
        };

        let mut errors = Vec::new();
        let mut problem = |message: String| {
            errors.push(Diagnostic::error("manifest.invalid", message).in_file(FEATURE_FILE));
        };
        if base.get("id").and_then(Value::as_str) != Some(source.feature()) {
            problem(format!(
                "`id` must be the bundle's feature id `{}`",
                source.feature()
            ));
        }

        let ui = string_map(base.remove("ui"), "ui", &mut problem);
        for (slot, path) in &ui {
            let in_ui_dir = [UI_DIR, REGIONS_DIR, NAVIGATION_DIR].iter().any(|dir| {
                path.strip_prefix(&format!("{dir}/"))
                    .is_some_and(|name| !name.contains('/') && name.ends_with(".json"))
            });
            if !in_ui_dir {
                problem(format!(
                    "ui `{slot}`: the tree must be a ui/<name>.json, regions/<name>.json or navigation/<name>.json file"
                ));
            } else if source.file(path).is_none() {
                problem(format!("ui `{slot}`: `{path}` is not in the bundle"));
            }
        }

        let mut logic = BTreeMap::new();
        let mut modules = BTreeMap::new();
        for (hook, path) in string_map(base.remove("logic"), "logic", &mut problem) {
            let stem = path
                .strip_prefix(&format!("{HOOKS_DIR}/"))
                .filter(|name| !name.contains('/') && !name.ends_with(".d.ts"))
                .and_then(|name| name.strip_suffix(".ts"));
            let Some(stem) = stem else {
                problem(format!(
                    "logic `{hook}`: the guard must be a hooks/<name>.ts file directly in hooks/"
                ));
                continue;
            };
            if source.file(&path).is_none() {
                problem(format!("logic `{hook}`: `{path}` is not in the bundle"));
                continue;
            }
            let module = format!("{HOOKS_DIR}/{stem}.wasm");
            if let Some(other) = modules.insert(module.clone(), hook.clone()) {
                problem(format!(
                    "logic `{hook}` and `{other}` use the same guard source; one source per hook"
                ));
                continue;
            }
            logic.insert(
                hook,
                GuardSource {
                    source: path,
                    module,
                },
            );
        }

        let storage = match base.remove("storage") {
            None => false,
            Some(Value::String(path)) if path == STORAGE_FILE => {
                if source.file(STORAGE_FILE).is_none() {
                    problem("storage: `storage.json` is not in the bundle".into());
                }
                true
            }
            Some(_) => {
                problem("`storage` must be \"storage.json\"".into());
                false
            }
        };
        if !storage && source.file(STORAGE_FILE).is_some() {
            problem("the bundle has storage.json, so `storage` must name it".into());
        }
        match base.remove("tests") {
            None => {}
            Some(Value::String(path)) if path == ACCEPTANCE_FILE => {
                if source.file(ACCEPTANCE_FILE).is_none() {
                    problem("tests: `tests/acceptance.json` is not in the bundle".into());
                }
            }
            Some(_) => problem("`tests` must be \"tests/acceptance.json\"".into()),
        }
        let tests = source.file(ACCEPTANCE_FILE).is_some();
        let pages = page_files(base.get("pages"), source, &mut problem);

        let template = Self {
            base,
            ui,
            logic,
            storage,
            tests,
            pages,
        };
        // Everything else: the protocol's own manifest rules, on the manifest it would become.
        let provisional = template.manifest(&FileDigests::new());
        if let Err(e) = validate_value(Document::FeatureManifest, &provisional) {
            problem(format!("the built manifest would be invalid: {e}"));
        }
        if errors.is_empty() {
            Ok(template)
        } else {
            Err(errors)
        }
    }

    /// The feature version.
    #[must_use]
    pub fn version(&self) -> &str {
        self.base
            .get("version")
            .and_then(Value::as_str)
            .unwrap_or_default()
    }

    /// Guards to compile, by hook.
    #[must_use]
    pub fn guards(&self) -> &BTreeMap<String, GuardSource> {
        &self.logic
    }

    /// The JSON files the artifact carries (UI trees, storage, acceptance fixtures), by path.
    /// Their artifact path is their source path.
    #[must_use]
    pub fn json_files(&self) -> Vec<String> {
        let mut files: Vec<String> = self.ui.values().cloned().collect();
        files.extend(self.pages.iter().cloned());
        if self.storage {
            files.push(STORAGE_FILE.to_owned());
        }
        if self.tests {
            files.push(ACCEPTANCE_FILE.to_owned());
        }
        files.sort();
        files.dedup();
        files
    }

    /// The built manifest: the template with every file member as a `fileRef` whose digest comes
    /// from `digests` (artifact path → digest; [`PLACEHOLDER_DIGEST`] where missing).
    #[must_use]
    pub fn manifest(&self, digests: &FileDigests) -> Value {
        let file_ref = |path: &str| {
            json!({
                "path": path,
                "digest": digests.get(path).map_or(PLACEHOLDER_DIGEST, String::as_str),
            })
        };
        let mut manifest = self.base.clone();
        manifest.insert(
            "ui".into(),
            Value::Object(
                self.ui
                    .iter()
                    .map(|(slot, path)| (slot.clone(), file_ref(path)))
                    .collect(),
            ),
        );
        manifest.insert(
            "logic".into(),
            Value::Object(
                self.logic
                    .iter()
                    .map(|(hook, guard)| (hook.clone(), file_ref(&guard.module)))
                    .collect(),
            ),
        );
        if self.storage {
            manifest.insert("storage".into(), file_ref(STORAGE_FILE));
        }
        if self.tests {
            manifest.insert("tests".into(), file_ref(ACCEPTANCE_FILE));
        }
        Value::Object(manifest)
    }
}

/// The page trees a template's `pages` pin: each must be a `pages/<name>.json` file of the
/// bundle. The rest of the member's shape is the manifest schema's to check.
fn page_files(
    pages: Option<&Value>,
    source: &SourceBundle,
    problem: &mut impl FnMut(String),
) -> Vec<String> {
    let Some(Value::Object(pages)) = pages else {
        return Vec::new();
    };
    let mut files = Vec::new();
    for (id, page) in pages {
        let Some(path) = page.pointer("/ui/path").and_then(Value::as_str) else {
            continue;
        };
        let in_pages_dir = path
            .strip_prefix(&format!("{PAGES_DIR}/"))
            .is_some_and(|name| !name.contains('/') && name.ends_with(".json"));
        if !in_pages_dir {
            problem(format!(
                "page `{id}`: the tree must be a pages/<name>.json file"
            ));
        } else if source.file(path).is_none() {
            problem(format!("page `{id}`: `{path}` is not in the bundle"));
        } else {
            files.push(path.to_owned());
        }
    }
    files
}

/// A `{ string: string }` member, reporting anything else.
fn string_map(
    value: Option<Value>,
    member: &str,
    problem: &mut impl FnMut(String),
) -> BTreeMap<String, String> {
    let Some(value) = value else {
        problem(format!("`{member}` is required (possibly empty)"));
        return BTreeMap::new();
    };
    let Value::Object(map) = value else {
        problem(format!("`{member}` must be an object of file paths"));
        return BTreeMap::new();
    };
    let mut out = BTreeMap::new();
    for (key, path) in map {
        match path {
            Value::String(path) => {
                out.insert(key, path);
            }
            _ => problem(format!("`{member}.{key}` must be a file path string")),
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    fn source(template: &Value, extra: &[&str]) -> SourceBundle {
        let mut files = BTreeMap::new();
        files.insert(
            FEATURE_FILE.to_owned(),
            serde_json::to_vec(template).unwrap(),
        );
        for path in extra {
            files.insert((*path).to_owned(), b"{}".to_vec());
        }
        SourceBundle::new("demo", files)
    }

    fn template() -> Value {
        json!({
            "protocol": 1,
            "id": "demo",
            "version": "1.0.0",
            "requires": {
                "slots": { "job.details.sidebar": "^1.0.0" },
                "resources": {}, "actions": {},
                "hooks": { "job.beforeComplete": "^1.0.0" },
                "components": {}
            },
            "permissions": [],
            "ui": { "job.details.sidebar": "ui/panel.json" },
            "logic": { "job.beforeComplete": "hooks/guard.ts" },
            "storage": "storage.json"
        })
    }

    #[test]
    fn templates_become_manifests() {
        let src = source(
            &template(),
            &[
                "ui/panel.json",
                "hooks/guard.ts",
                "storage.json",
                "tests/acceptance.json",
            ],
        );
        let parsed = Template::parse(&src).unwrap();
        assert_eq!(parsed.version(), "1.0.0");
        assert_eq!(
            parsed.guards()["job.beforeComplete"].module,
            "hooks/guard.wasm"
        );
        assert_eq!(
            parsed.json_files(),
            ["storage.json", "tests/acceptance.json", "ui/panel.json"]
        );
        let manifest = parsed.manifest(&FileDigests::new());
        assert_eq!(
            manifest["logic"]["job.beforeComplete"]["path"],
            "hooks/guard.wasm"
        );
        assert_eq!(manifest["tests"]["path"], "tests/acceptance.json");
        validate_value(Document::FeatureManifest, &manifest).unwrap();
    }

    #[test]
    fn pinned_pages_pass_through() {
        let mut value = template();
        value["requires"]["pageSurfaces"] = json!({ "custom.page": "^1.0.0" });
        value["pages"] = json!({
            "outstanding": {
                "surface": "custom.page", "slug": "outstanding", "title": "Outstanding",
                "ui": { "path": "pages/outstanding.json", "digest": PLACEHOLDER_DIGEST }
            }
        });
        let files = [
            "ui/panel.json",
            "hooks/guard.ts",
            "storage.json",
            "pages/outstanding.json",
        ];
        let parsed = Template::parse(&source(&value, &files)).unwrap();
        assert_eq!(
            parsed.json_files(),
            ["pages/outstanding.json", "storage.json", "ui/panel.json"]
        );
        let manifest = parsed.manifest(&FileDigests::new());
        assert_eq!(manifest["pages"], value["pages"]);
        assert_eq!(
            manifest["logic"]["job.beforeComplete"]["path"],
            "hooks/guard.wasm"
        );

        let missing = Template::parse(&source(&value, &files[..3])).unwrap_err();
        assert!(missing[0].message.contains("is not in the bundle"));
        value["pages"]["outstanding"]["ui"]["path"] = json!("ui/panel.json");
        let elsewhere = Template::parse(&source(&value, &files)).unwrap_err();
        assert!(elsewhere[0].message.contains("pages/<name>.json"));
    }

    #[test]
    fn menu_profiles_are_pinned_beside_the_guard() {
        let mut value = template();
        value["requires"]["slots"] = json!({ "app.navigation": "^1.0.0" });
        value["ui"] = json!({ "app.navigation": "navigation/app-navigation.json" });
        let files = [
            "navigation/app-navigation.json",
            "hooks/guard.ts",
            "storage.json",
        ];
        let parsed = Template::parse(&source(&value, &files)).unwrap();
        assert_eq!(
            parsed.json_files(),
            ["navigation/app-navigation.json", "storage.json"]
        );
        let digests = FileDigests::from([(
            "navigation/app-navigation.json".to_owned(),
            "sha256:2222222222222222222222222222222222222222222222222222222222222222".to_owned(),
        )]);
        assert_eq!(
            parsed.manifest(&digests)["ui"]["app.navigation"],
            json!({ "path": "navigation/app-navigation.json", "digest": digests["navigation/app-navigation.json"] })
        );
    }

    #[test]
    fn region_layouts_are_pinned_beside_the_guard() {
        let mut value = template();
        value["requires"]["slots"] = json!({ "job.details.main": "^1.0.0" });
        value["requires"]["components"] = json!({ "jobPhotos": "^1.0.0" });
        value["ui"] = json!({ "job.details.main": "regions/job-details-main.json" });
        let files = [
            "regions/job-details-main.json",
            "hooks/guard.ts",
            "storage.json",
        ];
        let parsed = Template::parse(&source(&value, &files)).unwrap();
        assert_eq!(
            parsed.json_files(),
            ["regions/job-details-main.json", "storage.json"]
        );
        let digests = FileDigests::from([(
            "regions/job-details-main.json".to_owned(),
            "sha256:1111111111111111111111111111111111111111111111111111111111111111".to_owned(),
        )]);
        let manifest = parsed.manifest(&digests);
        assert_eq!(
            manifest["ui"]["job.details.main"],
            json!({ "path": "regions/job-details-main.json", "digest": digests["regions/job-details-main.json"] })
        );
        assert_eq!(
            manifest["logic"]["job.beforeComplete"]["path"],
            "hooks/guard.wasm"
        );
        validate_value(Document::FeatureManifest, &manifest).unwrap();

        value["ui"] = json!({ "job.details.main": "regions/nested/job.json" });
        let nested = Template::parse(&source(
            &value,
            &["regions/nested/job.json", "hooks/guard.ts", "storage.json"],
        ))
        .unwrap_err();
        assert!(nested[0].message.contains("regions/<name>.json"));
    }

    #[test]
    fn bad_templates_are_reported() {
        let cases: Vec<(Value, &[&str], &str)> = vec![
            (
                json!({"id": "other"}),
                &["ui/panel.json", "hooks/guard.ts", "storage.json"],
                "feature id",
            ),
            (
                json!({"logic": {"job.beforeComplete": "hooks/lib/guard.ts"}}),
                &["ui/panel.json", "hooks/lib/guard.ts", "storage.json"],
                "directly in hooks",
            ),
            (
                json!({"logic": {"job.beforeComplete": "hooks/missing.ts"}}),
                &["ui/panel.json", "storage.json"],
                "not in the bundle",
            ),
            (
                json!({"ui": {"job.details.sidebar": "panel.json"}}),
                &["hooks/guard.ts", "storage.json"],
                "ui/<name>.json",
            ),
            (
                json!({"storage": "other.json"}),
                &["ui/panel.json", "hooks/guard.ts"],
                "storage",
            ),
            (
                json!({"extra": true}),
                &["ui/panel.json", "hooks/guard.ts", "storage.json"],
                "invalid",
            ),
            (
                json!({"logic": {"job.other": "hooks/guard.ts"}}),
                &["ui/panel.json", "hooks/guard.ts", "storage.json"],
                "invalid",
            ),
        ];
        for (patch, files, expected) in cases {
            let mut value = template();
            for (key, member) in patch.as_object().unwrap() {
                value[key] = member.clone();
            }
            let errors = Template::parse(&source(&value, files)).unwrap_err();
            let text: Vec<_> = errors.iter().map(|d| d.message.clone()).collect();
            assert!(
                text.iter().any(|m| m.contains(expected)),
                "{expected}: {text:?}"
            );
        }
    }
}
