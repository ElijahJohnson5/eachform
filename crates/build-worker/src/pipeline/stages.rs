//! The `validate` and `test` stages, and the runtime's verification of an artifact.

use std::collections::BTreeMap;

use eachform_protocol::{
    ContractBundle, Document, canonical_json, check_limits, decode, digest_bytes, parse_strict,
};
use eachform_runtime::installations::{LoadedFeature, contract_schemas, verify_feature_bundle};
use eachform_runtime::sandbox::SandboxEngine;

use super::{BuildInput, MANIFEST_FILE, Recipe, Run, Validated};
use crate::acceptance::{self, Fixtures};
use crate::diag::{Diagnostic, Severity};
use crate::report::TestOutcome;
use crate::source::{ACCEPTANCE_FILE, NAVIGATION_DIR, PAGES_DIR, REGIONS_DIR, UI_DIR, write_tree};
use crate::template::FileDigests;

/// The `validate` stage.
pub(super) fn validate(input: &BuildInput<'_>, run: &mut Run) -> Option<Validated> {
    let source = input.source;
    let errors = source.check();
    if !errors.is_empty() {
        run.diagnostics.extend(errors);
        return None;
    }
    let template = match Recipe::parse(source) {
        Ok(template) => template,
        Err(errors) => {
            run.diagnostics.extend(errors);
            return None;
        }
    };
    let contract_error = |message: String| Diagnostic::error("contract.invalid", message);
    let contract: ContractBundle = match decode(input.contract) {
        Ok(contract) => contract,
        Err(e) => {
            run.diagnostics.push(contract_error(format!(
                "the contract bundle is invalid: {e}"
            )));
            return None;
        }
    };
    let contract_digest = match parse_strict(input.contract)
        .ok()
        .and_then(|value| canonical_json(&value).ok())
    {
        Some(canonical) => digest_bytes(&canonical).as_str().to_owned(),
        None => {
            run.diagnostics.push(contract_error(
                "the contract bundle cannot be canonicalized".into(),
            ));
            return None;
        }
    };
    let schemas = match contract_schemas(&contract) {
        Ok(schemas) => schemas,
        Err(e) => {
            run.diagnostics.push(contract_error(e.to_string()));
            return None;
        }
    };

    let mut json_files = BTreeMap::new();
    for path in template.json_files() {
        let bytes = source.file(&path).unwrap_or_default();
        let canonical = check_limits(bytes, path_limits(&path))
            .map_err(|e| e.to_string())
            .and_then(|()| parse_strict(bytes).map_err(|e| e.to_string()))
            .and_then(|value| canonical_json(&value).map_err(|e| e.to_string()));
        match canonical {
            Ok(canonical) => {
                json_files.insert(path, canonical);
            }
            Err(message) => run
                .diagnostics
                .push(Diagnostic::error("json.invalid", message).in_file(&path)),
        }
    }
    let fixtures = match source.file(ACCEPTANCE_FILE).map(Fixtures::parse) {
        None => None,
        Some(Ok(fixtures)) => Some(fixtures),
        Some(Err(diagnostic)) => {
            run.diagnostics.push(diagnostic);
            None
        }
    };
    if run.diagnostics.iter().any(Diagnostic::is_error) {
        return None;
    }

    // The provisional artifact (no modules yet) against the contract, with the runtime's rules.
    let mut files = json_files.clone();
    let digests: FileDigests = files
        .iter()
        .map(|(path, bytes)| (path.clone(), digest_bytes(bytes).as_str().to_owned()))
        .collect();
    let manifest = canonical_json(&template.manifest(&digests)).ok()?;
    files.insert(MANIFEST_FILE.to_owned(), manifest);
    if let Err(diagnostic) = verify(&files, source.feature(), &contract, None) {
        run.diagnostics.push(diagnostic);
        return None;
    }
    if let Recipe::Declared(declared) = &template {
        run.diagnostics.push(Diagnostic::new(
            Severity::Info,
            "manifest.declarative",
            format!(
                "declarative bundle: manifest.json is passed through unchanged (manifest {}); nothing is compiled",
                declared.digest()
            ),
        ));
    }
    if !template.guards().is_empty() && fixtures.as_ref().is_none_or(|f| f.guards.is_empty()) {
        run.diagnostics.push(Diagnostic::warning(
            "tests.missing",
            "the feature has guards but tests/acceptance.json has no guard cases",
        ));
    }
    Some(Validated {
        template,
        contract,
        contract_digest,
        schemas,
        json_files,
        fixtures,
    })
}

/// The pre-parse limits of each JSON file kind (UI trees and storage have their own).
fn path_limits(path: &str) -> eachform_protocol::Limits {
    if path == ACCEPTANCE_FILE {
        eachform_protocol::Limits {
            max_bytes: acceptance::MAX_FIXTURE_BYTES,
            max_depth: acceptance::MAX_FIXTURE_DEPTH,
        }
    } else if [UI_DIR, PAGES_DIR, REGIONS_DIR, NAVIGATION_DIR]
        .iter()
        .any(|dir| path.starts_with(&format!("{dir}/")))
    {
        Document::UiTree.limits()
    } else {
        Document::FeatureStorage.limits()
    }
}

/// The `test` stage.
pub(super) fn test(validated: &Validated, feature: &LoadedFeature, run: &mut Run) -> bool {
    let Some(fixtures) = &validated.fixtures else {
        return true;
    };
    run.tests = acceptance::run(fixtures, feature, &validated.contract, &validated.schemas);
    let failed = run
        .tests
        .iter()
        .filter(|test| test.outcome == TestOutcome::Failed)
        .count();
    if failed > 0 {
        run.diagnostics.push(
            Diagnostic::error(
                "tests.failed",
                format!("{failed} of {} acceptance cases failed", run.tests.len()),
            )
            .in_file(ACCEPTANCE_FILE),
        );
    }
    failed == 0
}

/// Writes `files` to a temp directory and runs the runtime's bundle verification on it.
pub(super) fn verify(
    files: &BTreeMap<String, Vec<u8>>,
    feature: &str,
    contract: &ContractBundle,
    engine: Option<&SandboxEngine>,
) -> Result<LoadedFeature, Diagnostic> {
    let dir = tempfile::Builder::new()
        .prefix("p3b-artifact-")
        .tempdir()
        .map_err(|e| Diagnostic::error("internal", format!("work directory: {}", e.kind())))?;
    write_tree(dir.path(), files)
        .map_err(|e| Diagnostic::error("internal", format!("work directory: {}", e.kind())))?;
    let code = if engine.is_some() {
        "artifact.invalid"
    } else {
        "manifest.contract"
    };
    verify_feature_bundle(dir.path(), feature, contract, engine)
        .map_err(|e| Diagnostic::error(code, e.to_string()))
}
