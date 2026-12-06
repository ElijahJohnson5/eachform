//! Panels: decoding a UI tree file, its references to the contract and storage (rule 9), the
//! actions it triggers, and the panel or page as it will be served.

use std::collections::{BTreeMap, BTreeSet};

use eachform_protocol::{
    ContractBundle, Document, Expression, FeatureManifest, FeaturePage, FeatureStorage, Literal,
    PROTOCOL_VERSION, PageResolution, RecordOperation, ResolvedAction, ResolvedPage,
    SlotResolution, TreeTrigger, UiTree, check_tree_storage, decode, validate_value,
};
use serde_json::{Map, Value};

use super::LoadedPanel;
use super::steps;
use super::trees::check_text_inputs;

/// Decodes a UI tree file as a protocol `ui-tree` (all four stages, Phase 1 and Phase 2 nodes
/// alike). What the panel reads, writes and triggers is filled in by [`check_references`].
pub(super) fn load_panel(panel_id: String, bytes: &[u8]) -> Result<LoadedPanel, String> {
    let tree: UiTree = decode(bytes).map_err(|e| e.to_string())?;
    Ok(LoadedPanel {
        panel_id,
        tree,
        collections: BTreeMap::new(),
        operations: BTreeMap::new(),
        actions: BTreeMap::new(),
    })
}

/// The panel's references to the manifest, the feature's storage and the contract, and what the
/// panel will serve: resources in `requires.resources`; the tree fits the feature's storage
/// (`check_tree_storage`: record sources and `saveRecord`s on declared collections, form fields
/// compatible with the saved collection) plus the runtime's stricter text-input rules; every
/// action requested, declared, grantable and given an input its schema accepts. Fills in the
/// panel's `collections` and `actions`.
pub(super) fn check_references(
    manifest: &FeatureManifest,
    storage: Option<&FeatureStorage>,
    contract: &ContractBundle,
    panel: &mut LoadedPanel,
) -> Result<(), String> {
    let tree = &panel.tree;
    for (key, template) in &tree.data {
        if !manifest.requires.resources.contains_key(&template.resource) {
            return Err(format!(
                "data `{key}` uses resource `{}`, which is not in requires.resources",
                template.resource
            ));
        }
    }
    let triggers = tree.triggers();
    let saves = triggers.iter().any(|trigger| {
        matches!(trigger, TreeTrigger::Form { submit, .. }
            if submit.save_record.is_some() || submit.create_record.is_some())
    });
    let no_storage = FeatureStorage {
        protocol: PROTOCOL_VERSION,
        collections: BTreeMap::new(),
    };
    let declared = match storage {
        Some(storage) => storage,
        None if saves || !tree.records.is_empty() || !tree.queries.is_empty() => {
            return Err(
                "the tree reads or saves records, but the manifest declares no storage".into(),
            );
        }
        None => &no_storage,
    };
    let issues = check_tree_storage(tree, declared);
    if !issues.is_empty() {
        let issues: Vec<String> = issues.iter().map(ToString::to_string).collect();
        return Err(format!(
            "the tree does not fit the feature's storage: {}",
            issues.join("; ")
        ));
    }
    check_text_inputs(&tree.root, declared)?;

    let mut operations: BTreeMap<String, BTreeSet<RecordOperation>> = BTreeMap::new();
    let mut operation = |name: &str, op: RecordOperation| {
        operations.entry(name.to_owned()).or_default().insert(op);
    };
    for locator in tree.records.values() {
        operation(&locator.collection, RecordOperation::Read);
    }
    for query in tree.queries.values() {
        operation(&query.collection, RecordOperation::List);
    }
    for trigger in &triggers {
        if let TreeTrigger::Form { submit, .. } = trigger {
            if let Some(target) = &submit.save_record {
                operation(&target.collection, RecordOperation::Update);
            }
            if let Some(create) = &submit.create_record {
                operation(&create.collection, RecordOperation::Create);
            }
            for collection in steps::transitions(tree, submit) {
                operation(collection, RecordOperation::Transition);
            }
        }
    }
    // A board's moves (ADR-0038) are the `transition` operation on its query's collection.
    for collection in tree.board_transitions() {
        operation(collection, RecordOperation::Transition);
    }
    let mut collections = BTreeMap::new();
    for name in operations.keys() {
        if let Some(collection) = declared.collections.get(name) {
            collections.insert(name.clone(), collection.clone());
        }
    }
    let mut actions = BTreeMap::new();
    for trigger in &triggers {
        let (name, version) = match trigger {
            TreeTrigger::Form { id, submit } => {
                steps::check_actions(manifest, contract, id, submit, &mut actions)?;
                let Some(call) = &submit.then_action else {
                    continue;
                };
                let version = check_action(manifest, contract, &call.name, &call.input)
                    .map_err(|e| format!("form `{id}` thenAction: {e}"))?;
                (call.name.clone(), version)
            }
            TreeTrigger::Button {
                id, action, input, ..
            } => {
                let version = check_action(manifest, contract, action, input)
                    .map_err(|e| format!("button `{id}`: {e}"))?;
                ((*action).to_owned(), version)
            }
        };
        actions.insert(name, ResolvedAction { version });
    }
    panel.collections = collections;
    panel.operations = operations;
    panel.actions = actions;
    Ok(())
}

/// An action a panel triggers: in `requires.actions`, declared by the contract, every permission
/// it needs requested by the manifest, and an input that names only fields of the action's input
/// schema (when that schema is closed) and covers its required ones. Returns the contract's
/// version of the action.
pub(super) fn check_action(
    manifest: &FeatureManifest,
    contract: &ContractBundle,
    name: &str,
    input: &BTreeMap<String, Expression>,
) -> Result<String, String> {
    if !manifest.requires.actions.contains_key(name) {
        return Err(format!("action `{name}` is not in requires.actions"));
    }
    let Some(action) = contract.actions.get(name) else {
        return Err(format!("action `{name}` is not declared by the contract"));
    };
    for permission in &action.permissions {
        if !manifest.permissions.contains(permission) {
            return Err(format!(
                "action `{name}` needs permission `{permission}`, which the manifest does not request"
            ));
        }
    }
    let Some(schema) = contract.schemas.get(&action.input) else {
        return Err(format!(
            "action `{name}` input schema `{}` is not in the contract",
            action.input
        ));
    };
    if let Some(properties) = schema.get("properties").and_then(Value::as_object)
        && schema.get("additionalProperties") == Some(&Value::Bool(false))
        && let Some(field) = input.keys().find(|field| !properties.contains_key(*field))
    {
        return Err(format!(
            "action `{name}` input field `{field}` is not in its input schema"
        ));
    }
    let required = schema
        .get("required")
        .and_then(Value::as_array)
        .map(Vec::as_slice)
        .unwrap_or_default();
    if let Some(missing) = required
        .iter()
        .filter_map(Value::as_str)
        .find(|field| !input.contains_key(*field))
    {
        return Err(format!(
            "action `{name}` input does not set required field `{missing}`"
        ));
    }
    Ok(action.version.clone())
}
/// Validates the panel as it will be served as a protocol `slot-resolution` (all four stages):
/// the panel id pattern, the tree's canonical size, and requests, collections, forms and actions
/// matching the tree (including `check_tree_storage` against the carried collections). Resource
/// inputs are left empty and bound record ids get a placeholder; only those vary per request,
/// and the served panel is built by the same [`LoadedPanel::resolve`].
pub(super) fn check_servable(
    feature: &str,
    panel: &LoadedPanel,
    generation: u64,
) -> Result<(), String> {
    let probe = panel.resolve(
        feature,
        |_| Ok::<_, String>(Map::new()),
        |id| match id {
            Expression::Literal(Literal::String(id)) => Ok(id.clone()),
            Expression::Literal(_) => Err("a record id literal is not a string".to_owned()),
            Expression::Bind(_) => Ok("probe".to_owned()),
            Expression::Compute(_) => Err("a record id cannot be computed".to_owned()),
        },
        probe_scalar,
    )?;
    let probe = SlotResolution {
        generation,
        trace_id: "0".repeat(32),
        panels: vec![probe],
    };
    let value = serde_json::to_value(&probe).map_err(|e| e.to_string())?;
    validate_value(Document::SlotResolution, &value).map_err(|e| e.to_string())
}

/// A query `where` or `createRecord` `set` value in a probe: its literal, or a placeholder for a
/// binding (only literals are compared with the tree).
fn probe_scalar(expression: &Expression) -> Result<Value, String> {
    match expression {
        Expression::Literal(Literal::Null) => Err("a query or set value cannot be null".to_owned()),
        Expression::Literal(Literal::Bool(value)) => Ok(Value::Bool(*value)),
        Expression::Literal(Literal::Number(value)) => Ok(Value::Number(value.clone())),
        Expression::Literal(Literal::String(value)) => Ok(Value::String(value.clone())),
        Expression::Bind(_) => Ok(Value::String("probe".to_owned())),
        Expression::Compute(_) => Err("a query or set value cannot be computed".to_owned()),
    }
}

/// [`check_servable`] for a page: the page as it will be served passes the protocol's
/// `page-resolution` checks.
pub(super) fn check_servable_page(
    feature: &str,
    pages: &BTreeMap<String, FeaturePage>,
    page_id: &str,
    page: &FeaturePage,
    panel: &LoadedPanel,
    generation: u64,
) -> Result<(), String> {
    let probe = panel.resolve(
        feature,
        |_| Ok::<_, String>(Map::new()),
        |id| match id {
            Expression::Literal(Literal::String(id)) => Ok(id.clone()),
            Expression::Literal(_) => Err("a record id literal is not a string".to_owned()),
            Expression::Bind(_) => Ok("probe".to_owned()),
            Expression::Compute(_) => Err("a record id cannot be computed".to_owned()),
        },
        probe_scalar,
    )?;
    // A probe: what a breadcrumb carries does not change whether the page can be served.
    let (trail, parents) = super::page_place(pages, page_id, |_| None);
    let probe = PageResolution {
        generation,
        trace_id: "0".repeat(32),
        page: Some(ResolvedPage {
            slug: page.slug.clone(),
            title: page.title.clone(),
            trail,
            parents,
            navigation: page.navigation.clone(),
            audience: page.audience.clone(),
            panel: probe,
        }),
    };
    let value = serde_json::to_value(&probe).map_err(|e| e.to_string())?;
    validate_value(Document::PageResolution, &value).map_err(|e| e.to_string())
}
