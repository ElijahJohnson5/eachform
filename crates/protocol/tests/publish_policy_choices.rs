//! ADR-0035: a choice field that gains a value is `schema.additive`, so the Recommended preset
//! publishes it without review; the summary names the new choice.

#![allow(clippy::unwrap_used)]

use std::path::PathBuf;

use eachform_protocol::{
    ChangeFacts, Outcome, PolicyInputs, decode, evaluate_policy, recommended_policy,
};
use serde_json::{Value, json};

fn widened() -> ChangeFacts {
    let path = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("../../protocol/fixtures/valid/change-facts/purchase-date.json");
    let mut facts: Value = serde_json::from_slice(&std::fs::read(path).unwrap()).unwrap();
    let additive = &mut facts["facts"][0];
    additive["fields"] = json!([]);
    additive["choices"] = json!([{ "field": "status", "values": ["retired"] }]);
    decode(&serde_json::to_vec(&facts).unwrap()).unwrap()
}

#[test]
fn a_new_choice_on_a_published_field_publishes_under_recommended() {
    let inputs = PolicyInputs {
        tenant: "tenant-a".to_owned(),
        other_pages: 0,
        other_collections: 0,
        auto_publishes_last_hour: 0,
        guarded: false,
        slots: std::collections::BTreeMap::new(),
    };
    let decision = evaluate_policy(&recommended_policy(Vec::new()), &widened(), &inputs);
    assert_eq!(decision.outcome, Outcome::Permit);
    assert_eq!(decision.rules, ["own-data"]);
    let fact = &decision.facts[0];
    assert_eq!(fact.fact, "schema.additive");
    assert!(
        fact.summary
            .contains("the choice \u{201c}retired\u{201d} to status"),
        "{}",
        fact.summary
    );
}
