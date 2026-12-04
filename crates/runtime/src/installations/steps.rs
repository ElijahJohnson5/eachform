//! Action sequences on page forms (rule 14, ADR-0018): what a form's `steps` add to a loaded
//! panel (the actions they call, the `transition` operation) and to a resolved one (each step
//! with its substituted record or action name).

use std::collections::BTreeMap;

use eachform_protocol::{
    ContractBundle, FeatureManifest, FormSubmit, RecordLocator, ResolvedAction, ResolvedRecord,
    ResolvedStep, SubmitStep, UiTree,
};

use super::panels::check_action;

/// The collections a form's transition steps move a record of.
pub(super) fn transitions<'a>(
    tree: &'a UiTree,
    submit: &'a FormSubmit,
) -> impl Iterator<Item = &'a str> + 'a {
    submit.steps.iter().flatten().filter_map(|step| match step {
        SubmitStep::Transition(step) => tree
            .records
            .get(&step.transition.record)
            .map(|locator| locator.collection.as_str()),
        SubmitStep::Action(_) => None,
    })
}

/// Checks every action step of form `id` like a `thenAction` (requested, declared, grantable,
/// input fields of its schema) and adds it to the panel's actions.
pub(super) fn check_actions(
    manifest: &FeatureManifest,
    contract: &ContractBundle,
    id: &str,
    submit: &FormSubmit,
    actions: &mut BTreeMap<String, ResolvedAction>,
) -> Result<(), String> {
    for step in submit.steps.iter().flatten() {
        if let SubmitStep::Action(step) = step {
            let call = &step.action;
            let version = check_action(manifest, contract, &call.name, &call.input)
                .map_err(|e| format!("form `{id}` step `{}`: {e}", step.id))?;
            actions.insert(call.name.clone(), ResolvedAction { version });
        }
    }
    Ok(())
}

/// A form's steps as served: each transition with the record its record source reads (its id
/// substituted by `record`), each action by name; `None` for a form without steps.
pub(super) fn resolve<E>(
    tree: &UiTree,
    submit: &FormSubmit,
    record: &mut impl FnMut(&RecordLocator) -> Result<ResolvedRecord, E>,
) -> Result<Option<Vec<ResolvedStep>>, E> {
    let Some(steps) = &submit.steps else {
        return Ok(None);
    };
    let mut resolved = Vec::with_capacity(steps.len());
    for step in steps {
        resolved.push(match step {
            SubmitStep::Transition(step) => ResolvedStep {
                id: step.id.clone(),
                // The protocol checked that the data key is a record source.
                transition: tree
                    .records
                    .get(&step.transition.record)
                    .map(&mut *record)
                    .transpose()?,
                action: None,
            },
            SubmitStep::Action(step) => ResolvedStep {
                id: step.id.clone(),
                transition: None,
                action: Some(step.action.name.clone()),
            },
        });
    }
    Ok(Some(resolved))
}
