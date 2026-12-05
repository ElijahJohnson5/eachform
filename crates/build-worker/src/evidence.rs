//! Provider suites (ADR-0026): behavioural tests the provider owns, run against the exact built
//! artifact for release evidence.
//!
//! The control plane puts the current revision of each provider suite of the feature in the
//! lease (`build-lease.suites`). They are not part of the source bundle: the build container
//! never sees them, and the author's `tests/acceptance.json` never counts as one. After the
//! acceptance stage, the worker runs each suite whose hook the artifact guards, with the same
//! runner and production limits as the acceptance cases ([`crate::acceptance`]), against the
//! artifact the runtime's verification loaded, and reports one `evidence` entry per suite in the
//! build report. A failing (or unusable) suite never fails the build: drafts build without
//! evidence, and the control plane's approval gate is what refuses an artifact without passing
//! evidence.
//!
//! A suite is unusable when its fixtures do not hash to the digest the lease names, are not a
//! valid fixture document, have UI cases or call another hook: its entry then has no results
//! (so it can never count as passed) and a warning says why.

use std::collections::BTreeMap;

use eachform_protocol::{
    ContractBundle, ProviderSuite, SuiteEvidence, canonical_json, digest_bytes,
};
use eachform_runtime::installations::LoadedFeature;
use jsonschema::Validator;
use serde_json::Value;

use crate::acceptance::{self, Fixtures};
use crate::diag::Diagnostic;

/// One provider suite as the lease named it, with its fixtures decoded (or why not).
#[derive(Debug, Clone)]
pub struct Suite {
    /// The hook its cases call.
    pub hook: String,
    /// The provider's revision number.
    pub revision: u32,
    /// The digest the lease named (sha256 of the canonical fixtures).
    pub digest: String,
    fixtures: Result<Fixtures, String>,
}

impl Suite {
    /// The suite of a lease: its fixtures must hash to the digest the lease names.
    #[must_use]
    pub fn from_lease(suite: &ProviderSuite) -> Self {
        let fixtures = canonical_json(&Value::Object(suite.fixtures.clone()))
            .map_err(|e| e.to_string())
            .and_then(|bytes| {
                let digest = digest_bytes(&bytes);
                if digest.as_str() == suite.digest {
                    decode(&bytes, &suite.hook)
                } else {
                    Err(format!(
                        "its fixtures hash to {}, not to the digest the lease names",
                        digest.as_str()
                    ))
                }
            });
        Self {
            hook: suite.hook.clone(),
            revision: suite.revision,
            digest: suite.digest.clone(),
            fixtures,
        }
    }

    /// A suite from a local fixture file (`eachform-build-worker build --suite`), digest computed
    /// over its canonical form.
    ///
    /// # Errors
    ///
    /// The file is not strict JSON.
    pub fn from_bytes(hook: &str, revision: u32, bytes: &[u8]) -> Result<Self, String> {
        let value = eachform_protocol::parse_strict(bytes).map_err(|e| e.to_string())?;
        let canonical = canonical_json(&value).map_err(|e| e.to_string())?;
        Ok(Self {
            hook: hook.to_owned(),
            revision,
            digest: digest_bytes(&canonical).as_str().to_owned(),
            fixtures: decode(&canonical, hook),
        })
    }
}

/// A fixture document that holds only guard cases of `hook`.
fn decode(bytes: &[u8], hook: &str) -> Result<Fixtures, String> {
    let fixtures = Fixtures::parse(bytes).map_err(|diagnostic| diagnostic.message)?;
    if !fixtures.ui.is_empty() {
        return Err("a provider suite has guard cases only".into());
    }
    if fixtures.guards.is_empty() {
        return Err("the suite has no cases".into());
    }
    if let Some(case) = fixtures.guards.iter().find(|case| case.hook != hook) {
        return Err(format!(
            "case `{}` calls `{}`, not the suite's hook `{hook}`",
            case.name, case.hook
        ));
    }
    Ok(fixtures)
}

/// Runs every suite whose hook is in `guarded` against the verified `feature`; one entry per suite
/// run, in the lease's order. Unusable suites get an entry without results and a warning.
#[must_use]
pub fn run(
    suites: &[Suite],
    guarded: &[&str],
    feature: &LoadedFeature,
    contract: &ContractBundle,
    schemas: &BTreeMap<String, Validator>,
    diagnostics: &mut Vec<Diagnostic>,
) -> Vec<SuiteEvidence> {
    let mut evidence = Vec::new();
    for suite in suites.iter().filter(|s| guarded.contains(&s.hook.as_str())) {
        let tests = match &suite.fixtures {
            Ok(fixtures) => acceptance::run(fixtures, feature, contract, schemas),
            Err(why) => {
                diagnostics.push(Diagnostic::warning(
                    "evidence.suite_invalid",
                    format!(
                        "the provider suite for {} (revision {}) could not run: {why}",
                        suite.hook, suite.revision
                    ),
                ));
                Vec::new()
            }
        };
        evidence.push(SuiteEvidence {
            hook: suite.hook.clone(),
            revision: suite.revision,
            digest: suite.digest.clone(),
            tests,
        });
    }
    evidence
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn case(name: &str, hook: &str) -> Value {
        json!({
            "name": name, "hook": hook,
            "input": { "job": {}, "evidence": {} },
            "expect": { "allowed": true }
        })
    }

    fn suite(fixtures: &Value, digest: Option<&str>) -> Suite {
        let canonical = canonical_json(fixtures).unwrap();
        let Value::Object(map) = fixtures.clone() else {
            panic!("an object")
        };
        Suite::from_lease(&ProviderSuite {
            hook: "job.beforeComplete".into(),
            revision: 3,
            digest: digest.map_or_else(
                || digest_bytes(&canonical).as_str().to_owned(),
                str::to_owned,
            ),
            fixtures: map,
        })
    }

    #[test]
    fn a_lease_suite_decodes_when_its_digest_matches() {
        let fixtures = json!({ "protocol": 1, "guards": [case("a", "job.beforeComplete")] });
        let decoded = suite(&fixtures, None);
        assert_eq!(decoded.revision, 3);
        assert_eq!(decoded.fixtures.unwrap().guards.len(), 1);
    }

    #[test]
    fn unusable_suites_say_why() {
        let good = json!({ "protocol": 1, "guards": [case("a", "job.beforeComplete")] });
        let cases = [
            (
                suite(&good, Some(&format!("sha256:{}", "0".repeat(64)))),
                "not to the digest the lease names",
            ),
            (
                suite(
                    &json!({ "protocol": 1, "guards": [case("a", "job.beforeCancel")] }),
                    None,
                ),
                "not the suite's hook",
            ),
            (
                suite(
                    &json!({ "protocol": 1, "ui": [{ "name": "u", "slot": "s", "slotContext": {}, "expect": { "panel": null } }] }),
                    None,
                ),
                "guard cases only",
            ),
            (suite(&json!({ "protocol": 1 }), None), "no cases"),
            (
                suite(&json!({ "protocol": 2, "guards": [] }), None),
                "protocol 2",
            ),
        ];
        for (decoded, expected) in cases {
            let why = decoded.fixtures.unwrap_err();
            assert!(why.contains(expected), "{expected}: {why}");
        }
    }

    #[test]
    fn a_local_file_gets_its_canonical_digest() {
        let text = br#"{ "guards": [ { "name": "a", "hook": "job.beforeComplete", "input": { "job": {}, "evidence": {} }, "expect": { "allowed": true } } ], "protocol": 1 }"#;
        let local = Suite::from_bytes("job.beforeComplete", 1, text).unwrap();
        let value: Value = serde_json::from_slice(text).unwrap();
        assert_eq!(
            local.digest,
            digest_bytes(&canonical_json(&value).unwrap()).as_str()
        );
        assert!(local.fixtures.is_ok());
    }
}
