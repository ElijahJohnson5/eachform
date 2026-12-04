//! Preview fixtures (spec §6 Preview): synthetic data a draft's UI trees are rendered with,
//! checked against the environment's active contract. Previews never read live host data and
//! never call a host; this only validates what the author typed.

use std::collections::BTreeMap;

use eachform_protocol::ContractBundle;
use jsonschema::{Draft, PatternOptions};
use serde::Serialize;
use serde_json::{Map, Value};

use crate::actions::access::Member;
use crate::actions::contracts;
use crate::models::{Ability, Environment};
use crate::support::errors::RegistryError;
use crate::support::json;

/// Fixture values checked per request, and errors reported per value.
const MAX_FIXTURES: usize = 32;
const MAX_ERRORS: usize = 10;
/// Compiled `pattern`s (host-written, in contract schemas) use the linear-time `regex` engine
/// with a size cap, so a hostile pattern cannot stall the control plane.
const PATTERN_SIZE_LIMIT: usize = 1 << 20;

/// What a fixture value is checked as: a resource's output or a slot's context.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum Target {
    Resource,
    Slot,
}

/// One problem with a fixture value.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Issue {
    pub target: Target,
    pub name: String,
    /// JSON pointer into the value (empty for the value itself).
    pub path: String,
    pub message: String,
}

/// Checks fixture values against the environment's active contract: each resource value
/// against the resource's output schema, each slot context against the slot's context schema.
/// An unknown resource or slot is an issue too, since the contract would never admit it.
pub async fn check_fixtures(
    member: &Member,
    environment: &Environment,
    resources: &Map<String, Value>,
    slots: &Map<String, Value>,
) -> laravel::Result<Vec<Issue>> {
    member.authorize(Ability::View)?;
    if resources.len() + slots.len() > MAX_FIXTURES {
        return Err(RegistryError::invalid(format!(
            "Check at most {MAX_FIXTURES} fixture values at once."
        )));
    }
    let contract = contracts::active(environment)
        .await?
        .ok_or_else(|| RegistryError::conflict("The environment has no active contract."))?;
    let bundle: ContractBundle = json::from_value(contract.bundle)?;

    let mut issues = Vec::new();
    for (name, value) in resources {
        let schema = bundle.resources.get(name).map(|resource| resource.output.as_str());
        check(&bundle.schemas, Target::Resource, name, schema, value, &mut issues);
    }
    for (name, value) in slots {
        let schema = bundle.slots.get(name).map(|slot| slot.context.as_str());
        check(&bundle.schemas, Target::Slot, name, schema, value, &mut issues);
    }
    Ok(issues)
}

/// Problems of `value` against a JSON Schema (2020-12, offline, linear-time patterns), as
/// `(instance path, message)`; `None` when the schema does not compile.
pub fn schema_errors(schema: &Value, value: &Value) -> Option<Vec<(String, String)>> {
    let validator = jsonschema::options()
        .with_draft(Draft::Draft202012)
        .offline()
        .should_validate_formats(false)
        .with_pattern_options(PatternOptions::regex().size_limit(PATTERN_SIZE_LIMIT))
        .build(schema)
        .ok()?;
    Some(
        validator
            .iter_errors(value)
            .take(MAX_ERRORS)
            .map(|error| {
                (
                    error.instance_path().as_str().to_owned(),
                    error.masked().to_string().chars().take(300).collect(),
                )
            })
            .collect(),
    )
}

pub(crate) fn check(
    schemas: &BTreeMap<String, Map<String, Value>>,
    target: Target,
    name: &str,
    schema: Option<&str>,
    value: &Value,
    issues: &mut Vec<Issue>,
) {
    let issue = |path: String, message: String| Issue {
        target,
        name: name.chars().take(128).collect(),
        path,
        message,
    };
    let Some(schema) = schema.and_then(|key| schemas.get(key)) else {
        issues.push(issue(
            String::new(),
            "The active contract does not declare this.".to_owned(),
        ));
        return;
    };
    match schema_errors(&Value::Object(schema.clone()), value) {
        Some(errors) => issues.extend(errors.into_iter().map(|(path, message)| issue(path, message))),
        None => issues.push(issue(String::new(), "The contract schema does not compile.".to_owned())),
    }
}
