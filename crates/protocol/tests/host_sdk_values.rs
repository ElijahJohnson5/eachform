//! The host-SDK values cases (`protocol/fixtures/host-sdk/values/*.json`, generated from the TS
//! `@eachform/protocol/values`) against `eachform_protocol::values`, the functions a Rust host
//! SDK runs server-side. Every file in the directory must name a function this runner knows,
//! every case must hold its inputs and expectation, and every result must match exactly
//! (problem messages included). Run with and without `arbitrary_precision`
//! (`mise run rust:test-protocol-features`).

#![allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)]

mod values_support;

use std::cmp::Ordering;

use eachform_protocol::values::{
    KindFieldSpec, OrderableRecord, RecordOrder, ReferenceChoice, compare_field_values, evaluate,
    is_calendar_date, is_utc_instant, kind_value_problem, request_day, sort_records,
    stored_kind_problem, test,
};
use eachform_protocol::{Condition, Expression};
use serde::Deserialize;
use serde_json::{Map, Value, json};
use values_support::{Outcomes, OwnedScope, case_file, fixture_path};

/// Each values file and the function it names.
const FILES: [(&str, &str); 6] = [
    ("dates.json", "dates"),
    ("evaluate.json", "evaluate"),
    ("field-values.json", "kindValueProblem"),
    ("order.json", "order"),
    ("request-day.json", "requestDay"),
    ("stored-values.json", "storedKindProblem"),
];

/// Runs every case of `file` through `run`, which returns the result and the member the case
/// keeps its expectation in.
fn run_file(file: &str, run: impl Fn(&Value) -> (Value, &'static str)) {
    let (function, cases) = case_file(&format!("host-sdk/values/{file}"));
    let named = FILES
        .iter()
        .find(|(name, _)| *name == file)
        .expect("listed");
    assert_eq!(function.as_deref(), Some(named.1), "{file}: function");
    let mut outcomes = Outcomes::default();
    for case in &cases {
        let name = case["name"].as_str().expect("name");
        let (actual, key) = run(case);
        let expected = case
            .get(key)
            .unwrap_or_else(|| panic!("{file}: {name}: no `{key}`"));
        outcomes.check(name, &actual, expected);
    }
    outcomes.finish(file, cases.len());
}

#[test]
fn every_values_file_is_run() {
    let dir = fixture_path("host-sdk/values");
    let mut found: Vec<String> = std::fs::read_dir(&dir)
        .unwrap()
        .map(|entry| entry.unwrap().file_name().into_string().unwrap())
        .collect();
    found.sort();
    let known: Vec<&str> = FILES.iter().map(|(name, _)| *name).collect();
    assert_eq!(found, known, "a values file this runner does not run");
}

#[test]
fn evaluate_cases() {
    run_file("evaluate.json", |case| {
        let owned = OwnedScope::of(&case["scope"]);
        let scope = owned.scope();
        if let Some(condition) = case.get("condition") {
            let condition: Condition = serde_json::from_value(condition.clone()).unwrap();
            return (Value::Bool(test(&condition, &scope)), "holds");
        }
        let expression: Expression = serde_json::from_value(case["expression"].clone()).unwrap();
        (evaluate(&expression, &scope).to_json(), "value")
    });
}

#[test]
fn field_value_cases() {
    run_file("field-values.json", |case| {
        let field: KindFieldSpec = serde_json::from_value(case["field"].clone()).unwrap();
        let choices: Vec<ReferenceChoice> = case
            .get("choices")
            .map(|choices| serde_json::from_value(choices.clone()).unwrap())
            .unwrap_or_default();
        // The port writes money limits in en-US only; a case in another locale is not run.
        let locale = case.get("locale").map(|locale| locale.as_str().unwrap());
        assert!(matches!(locale, None | Some("en-US")), "locale {locale:?}");
        let problem = kind_value_problem(&field, case.get("value"), &choices);
        (json!(problem), "problem")
    });
}

#[test]
fn stored_value_cases() {
    run_file("stored-values.json", |case| {
        (
            json!(stored_kind_problem(&case["schema"], case.get("value"))),
            "problem",
        )
    });
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Record {
    id: String,
    created_at: String,
    body: Map<String, Value>,
}

impl OrderableRecord for Record {
    fn id(&self) -> &str {
        &self.id
    }
    fn created_at(&self) -> &str {
        &self.created_at
    }
    fn body(&self) -> &Map<String, Value> {
        &self.body
    }
}

#[test]
fn order_cases() {
    run_file("order.json", |case| {
        if let Some(records) = case.get("records") {
            let mut records: Vec<Record> = serde_json::from_value(records.clone()).unwrap();
            let order: Option<RecordOrder> = case
                .get("order")
                .map(|order| serde_json::from_value(order.clone()).unwrap());
            sort_records(&mut records, order.as_ref());
            let ids: Vec<&str> = records.iter().map(|record| record.id.as_str()).collect();
            return (json!(ids), "sorted");
        }
        let choices: Option<Vec<String>> = case
            .get("choices")
            .map(|choices| serde_json::from_value(choices.clone()).unwrap());
        let sign = match compare_field_values(case.get("a"), case.get("b"), choices.as_deref()) {
            Ordering::Less => -1,
            Ordering::Equal => 0,
            Ordering::Greater => 1,
        };
        (json!(sign), "compare")
    });
}

#[test]
fn request_day_cases() {
    run_file("request-day.json", |case| {
        let epoch_ms = case["epochMs"].as_i64().expect("integer epochMs");
        let zone = case.get("timeZone").map(|zone| zone.as_str().unwrap());
        let day = request_day(epoch_ms, zone).expect("a day");
        (serde_json::to_value(day).unwrap(), "day")
    });
}

#[test]
fn date_cases() {
    run_file("dates.json", |case| {
        // Both functions take any value in TS and are false for anything but a string.
        let text = case.get("value").and_then(Value::as_str);
        let is = json!({
            "calendarDate": text.is_some_and(is_calendar_date),
            "utcInstant": text.is_some_and(is_utc_instant),
        });
        (is, "is")
    });
}
