//! Shared by the values fixture runners: case files, scopes and JSON comparison.

#![allow(dead_code, clippy::unwrap_used, clippy::expect_used, clippy::panic)]

use std::path::PathBuf;

use eachform_protocol::values::{EvalScope, RequestDay, js_number};
use serde_json::{Map, Value};

/// `protocol/fixtures/<relative>`.
pub(crate) fn fixture_path(relative: &str) -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("../../protocol/fixtures")
        .join(relative)
}

/// A case file: its `function` member (if any) and its cases.
pub(crate) fn case_file(relative: &str) -> (Option<String>, Vec<Value>) {
    let path = fixture_path(relative);
    let bytes = std::fs::read(&path).unwrap_or_else(|err| panic!("{}: {err}", path.display()));
    let suite: Value = serde_json::from_slice(&bytes).unwrap();
    let function = suite
        .get("function")
        .and_then(Value::as_str)
        .map(str::to_owned);
    let cases = suite["cases"].as_array().expect("cases").clone();
    assert!(!cases.is_empty(), "{relative}: no cases");
    (function, cases)
}

/// A case's `scope` ({data, slot, item?, form?, now?}), owned.
#[derive(Debug)]
pub(crate) struct OwnedScope {
    data: Map<String, Value>,
    slot: Map<String, Value>,
    item: Option<Value>,
    form: Option<Map<String, Value>>,
    now: Option<RequestDay>,
}

impl OwnedScope {
    pub(crate) fn of(value: &Value) -> Self {
        let object = |key: &str| value.get(key).and_then(Value::as_object).cloned();
        let known = ["data", "slot", "item", "form", "now"];
        for key in value.as_object().expect("scope").keys() {
            assert!(known.contains(&key.as_str()), "unknown scope member {key}");
        }
        Self {
            data: object("data").expect("scope.data"),
            slot: object("slot").expect("scope.slot"),
            item: value.get("item").cloned(),
            form: object("form"),
            now: value
                .get("now")
                .map(|now| serde_json::from_value(now.clone()).expect("scope.now")),
        }
    }

    pub(crate) fn scope(&self) -> EvalScope<'_> {
        let mut scope = EvalScope::new(&self.data, &self.slot);
        if let Some(item) = &self.item {
            scope = scope.with_item(item);
        }
        if let Some(form) = &self.form {
            scope = scope.with_form(form);
        }
        if let Some(now) = &self.now {
            scope = scope.with_now(now.clone());
        }
        scope
    }
}

/// JSON equality with numbers compared as the doubles `JSON.parse` makes of them, so the
/// comparison does not depend on `arbitrary_precision` or on how a number is spelled.
pub(crate) fn json_equal(actual: &Value, expected: &Value) -> bool {
    match (actual, expected) {
        (Value::Number(a), Value::Number(b)) => js_number(a) == js_number(b),
        (Value::Array(a), Value::Array(b)) => {
            a.len() == b.len() && a.iter().zip(b).all(|(x, y)| json_equal(x, y))
        }
        (Value::Object(a), Value::Object(b)) => {
            a.len() == b.len()
                && a.iter()
                    .all(|(key, x)| b.get(key).is_some_and(|y| json_equal(x, y)))
        }
        _ => actual == expected,
    }
}

/// Collects mismatches and fails with all of them at once.
#[derive(Debug, Default)]
pub(crate) struct Outcomes {
    pub(crate) checked: usize,
    pub(crate) failures: Vec<String>,
}

impl Outcomes {
    pub(crate) fn check(&mut self, name: &str, actual: &Value, expected: &Value) {
        self.checked += 1;
        if !json_equal(actual, expected) {
            self.failures
                .push(format!("{name}: got {actual}, expected {expected}"));
        }
    }

    /// Fails unless every one of `cases` cases was checked and all matched.
    pub(crate) fn finish(self, file: &str, cases: usize) {
        assert!(
            self.failures.is_empty(),
            "{file}: {} of {cases} cases failed:\n{}",
            self.failures.len(),
            self.failures.join("\n")
        );
        assert_eq!(self.checked, cases, "{file}: cases skipped");
    }
}
