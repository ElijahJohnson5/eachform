//! The shared UI tree expression fixtures (`protocol/fixtures/expressions/`), which the TS
//! evaluator, the renderer and the live preview also run, against `eachform_protocol::values`:
//! `evaluate.json` (expressions and conditions) and `form-rules.json` (which form fields are
//! shown, hidden and required).

#![allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)]

mod values_support;

use eachform_protocol::values::{evaluate, form_field, test, walk_form_rules};
use eachform_protocol::{Condition, Expression, UiNode};
use serde_json::{Value, json};
use values_support::{Outcomes, OwnedScope, case_file};

#[test]
fn expression_cases() {
    let file = "expressions/evaluate.json";
    let (_, cases) = case_file(file);
    let mut outcomes = Outcomes::default();
    for case in &cases {
        let name = case["name"].as_str().expect("name");
        let owned = OwnedScope::of(&case["scope"]);
        let scope = owned.scope();
        if let Some(condition) = case.get("condition") {
            let condition: Condition = serde_json::from_value(condition.clone()).unwrap();
            let holds = Value::Bool(test(&condition, &scope));
            outcomes.check(name, &holds, case.get("holds").expect("holds"));
        } else {
            let expression: Expression =
                serde_json::from_value(case["expression"].clone()).unwrap();
            let value = evaluate(&expression, &scope).to_json();
            outcomes.check(name, &value, case.get("value").expect("value"));
        }
    }
    outcomes.finish(file, cases.len());
}

#[test]
fn form_rule_cases() {
    let file = "expressions/form-rules.json";
    let (_, cases) = case_file(file);
    let mut outcomes = Outcomes::default();
    for case in &cases {
        let name = case["name"].as_str().expect("name");
        let owned = OwnedScope::of(&case["scope"]);
        let children: Vec<UiNode> = serde_json::from_value(case["children"].clone()).unwrap();
        let values = case["values"].as_object().expect("values");
        let rules = walk_form_rules(&children, &owned.scope(), |field| {
            let (name, _) = form_field(field).expect("a field");
            values.get(name).cloned().unwrap_or(Value::Null)
        });
        // The fixtures list hidden and required fields sorted.
        let sorted = |mut names: Vec<String>| {
            names.sort();
            names
        };
        let actual = json!({
            "shown": rules.shown,
            "hidden": sorted(rules.hidden),
            "required": sorted(rules.required),
        });
        let expected = json!({
            "shown": case["shown"],
            "hidden": case["hidden"],
            "required": case["required"],
        });
        outcomes.check(name, &actual, &expected);
    }
    outcomes.finish(file, cases.len());
}
