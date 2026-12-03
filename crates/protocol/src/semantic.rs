//! Cross-reference checks that JSON Schema cannot express. Run only on schema-valid values;
//! mirrored in `packages/protocol/src/semantic.ts`.

use std::collections::BTreeSet;

use serde_json::{Map, Value};

use crate::canonical::canonical_json;
use crate::documents::Document;
use crate::error::{ProtocolError, Stage};

/// Most nodes in one UI tree.
pub const MAX_UI_TREE_NODES: usize = 200;
/// Deepest node in a UI tree; the root is depth 1.
pub const MAX_UI_TREE_DEPTH: usize = 12;
/// Deepest condition nesting in a `when` test; the test itself is depth 1.
pub const MAX_CONDITION_DEPTH: usize = 4;
/// Largest canonical (RFC 8785) size of a UI tree embedded in a slot resolution or response.
pub const MAX_UI_TREE_BYTES: usize = 16 * 1024;

/// Runs the semantic checks for `doc` on a schema-valid `value`.
///
/// # Errors
///
/// [`Stage::Semantic`] describing the first inconsistency found.
pub fn check_semantics(doc: Document, value: &Value) -> Result<(), ProtocolError> {
    let result = match doc {
        Document::ContractBundle => check_contract_bundle(value),
        Document::FeatureManifest => check_feature_manifest(value),
        Document::UiTree => check_ui_tree(value),
        Document::SlotResolution => check_panels(value, true),
        Document::SlotResponse => check_panels(value, false),
        Document::LocalInstallationConfig => check_local_installation_config(value),
        Document::FeatureStorage => check_feature_storage(value),
        Document::GuardEnvelope
        | Document::GuardResult
        | Document::EvaluationOutcome
        | Document::JobBeforeCompleteInputV1
        | Document::SlotRequest
        | Document::RuntimeHealth => Ok(()),
    };
    result.map_err(|message| ProtocolError::new(Stage::Semantic, message))
}

fn array(value: Option<&Value>) -> &[Value] {
    value.and_then(Value::as_array).map_or(&[], Vec::as_slice)
}

fn check_expression(
    expression: Option<&Value>,
    data_keys: &Map<String, Value>,
) -> Result<(), String> {
    let Some(path) = expression
        .and_then(|e| e.get("bind"))
        .and_then(Value::as_str)
    else {
        return Ok(());
    };
    let mut segments = path.split('.');
    if segments.next() == Some("data") {
        let key = segments.next().unwrap_or("");
        if !data_keys.contains_key(key) {
            return Err(format!(
                "binding `{path}` names undeclared data key `{key}`"
            ));
        }
    }
    Ok(())
}

fn check_condition(
    condition: &Value,
    depth: usize,
    data_keys: &Map<String, Value>,
) -> Result<(), String> {
    if depth > MAX_CONDITION_DEPTH {
        return Err(format!("condition nesting exceeds {MAX_CONDITION_DEPTH}"));
    }
    let Some(condition) = condition.as_object() else {
        return Ok(());
    };
    for (operator, operand) in condition {
        match operator.as_str() {
            "not" => check_condition(operand, depth + 1, data_keys)?,
            "all" | "any" => {
                for item in array(Some(operand)) {
                    check_condition(item, depth + 1, data_keys)?;
                }
            }
            "truthy" => check_expression(Some(operand), data_keys)?,
            _ => {
                for item in array(Some(operand)) {
                    check_expression(Some(item), data_keys)?;
                }
            }
        }
    }
    Ok(())
}

struct TreeWalk<'a> {
    data_keys: &'a Map<String, Value>,
    count: usize,
}

impl TreeWalk<'_> {
    fn visit(&mut self, node: &Value, depth: usize) -> Result<(), String> {
        self.count += 1;
        if self.count > MAX_UI_TREE_NODES {
            return Err(format!("more than {MAX_UI_TREE_NODES} nodes"));
        }
        if depth > MAX_UI_TREE_DEPTH {
            return Err(format!("node depth exceeds {MAX_UI_TREE_DEPTH}"));
        }
        check_expression(node.get("value"), self.data_keys)?;
        for item in array(node.get("items")) {
            check_expression(item.get("value"), self.data_keys)?;
        }
        if node.get("type").and_then(Value::as_str) == Some("when")
            && let Some(test) = node.get("test")
        {
            check_condition(test, 1, self.data_keys)?;
        }
        for child in array(node.get("children")) {
            self.visit(child, depth + 1)?;
        }
        for field in ["then", "else"] {
            if let Some(child) = node.get(field) {
                self.visit(child, depth + 1)?;
            }
        }
        Ok(())
    }
}

/// Checks a schema-valid `ui-tree`: node count, node depth, condition depth and that every
/// `data.<key>` binding names a declared data key.
fn check_ui_tree(tree: &Value) -> Result<(), String> {
    let mut walk = TreeWalk {
        data_keys: object(tree, "data")?,
        count: 0,
    };
    walk.visit(tree.get("root").unwrap_or(&Value::Null), 1)
}

/// Panels in a slot resolution or slot response; `resources` compares resource names too.
fn check_panels(document: &Value, resources: bool) -> Result<(), String> {
    let mut seen = BTreeSet::new();
    for (index, panel) in array(document.get("panels")).iter().enumerate() {
        let feature = panel.get("feature").and_then(Value::as_str).unwrap_or("");
        let panel_id = panel.get("panelId").and_then(Value::as_str).unwrap_or("");
        if !seen.insert((feature, panel_id)) {
            return Err(format!(
                "panels[{index}]: duplicate panel {feature}/{panel_id}"
            ));
        }
        let tree = panel.get("tree").unwrap_or(&Value::Null);
        check_ui_tree(tree).map_err(|err| format!("panels[{index}].tree: {err}"))?;
        let size = canonical_json(tree).map_err(|err| err.to_string())?.len();
        if size > MAX_UI_TREE_BYTES {
            return Err(format!(
                "panels[{index}].tree is larger than {MAX_UI_TREE_BYTES} bytes"
            ));
        }
        let declared = object(tree, "data")?;
        let data = object(panel, "data")?;
        if !same_keys(declared, data) {
            return Err(format!(
                "panels[{index}].data keys differ from the tree's data keys"
            ));
        }
        if !resources {
            continue;
        }
        for (key, template) in declared {
            let expected = template.get("resource");
            let actual = data.get(key).and_then(|request| request.get("resource"));
            if expected.is_none() || actual != expected {
                return Err(format!(
                    "panels[{index}].data.{key} is not a call to the tree's resource"
                ));
            }
        }
    }
    Ok(())
}

fn same_keys(a: &Map<String, Value>, b: &Map<String, Value>) -> bool {
    let a: BTreeSet<&String> = a.keys().collect();
    let b: BTreeSet<&String> = b.keys().collect();
    a == b
}

fn check_local_installation_config(config: &Value) -> Result<(), String> {
    let features = object(config, "features")?;
    let mut seen = BTreeSet::new();
    for (index, installation) in array(config.get("installations")).iter().enumerate() {
        let feature = installation
            .get("feature")
            .and_then(Value::as_str)
            .unwrap_or("");
        if !features.contains_key(feature) {
            return Err(format!(
                "installations[{index}].feature `{feature}` is not in features"
            ));
        }
        let tenant = installation
            .get("tenantId")
            .and_then(Value::as_str)
            .unwrap_or("");
        if !seen.insert((tenant, feature)) {
            return Err(format!(
                "installations[{index}]: duplicate installation {tenant} {feature}"
            ));
        }
    }
    Ok(())
}

fn object<'a>(value: &'a Value, key: &str) -> Result<&'a Map<String, Value>, String> {
    value
        .get(key)
        .and_then(Value::as_object)
        .ok_or_else(|| format!("missing object `{key}`"))
}

fn check_contract_bundle(bundle: &Value) -> Result<(), String> {
    let schemas = object(bundle, "schemas")?;
    let permissions = object(bundle, "permissions")?;
    let sections: [(&str, &[&str]); 5] = [
        ("slots", &["context"]),
        ("resources", &["input", "output"]),
        ("actions", &["input", "output"]),
        ("hooks", &["input"]),
        ("components", &["props"]),
    ];
    for (section, schema_fields) in sections {
        for (name, primitive) in object(bundle, section)? {
            for field in schema_fields {
                let key = primitive.get(*field).and_then(Value::as_str).unwrap_or("");
                if !schemas.contains_key(key) {
                    return Err(format!(
                        "{section}.{name}.{field} references unknown schema `{key}`"
                    ));
                }
            }
            let required = primitive.get("permissions").and_then(Value::as_array);
            for permission in required.into_iter().flatten() {
                let permission = permission.as_str().unwrap_or("");
                if !permissions.contains_key(permission) {
                    return Err(format!(
                        "{section}.{name}.permissions references undeclared permission `{permission}`"
                    ));
                }
            }
        }
    }
    Ok(())
}

fn check_feature_manifest(manifest: &Value) -> Result<(), String> {
    let requires = manifest
        .get("requires")
        .ok_or_else(|| "missing object `requires`".to_owned())?;
    let ui = object(manifest, "ui")?;
    let logic = object(manifest, "logic")?;
    if ui.is_empty() && logic.is_empty() {
        return Err("a feature needs at least one ui or logic entry".to_owned());
    }
    for (field, section) in [("ui", "slots"), ("logic", "hooks")] {
        let required = object(requires, section)?;
        for name in object(manifest, field)?.keys() {
            if !required.contains_key(name) {
                return Err(format!(
                    "{field}.{name} is not listed in requires.{section}"
                ));
            }
        }
    }
    Ok(())
}

/// Field types an index may name.
const INDEXABLE_TYPES: [&str; 3] = ["string", "integer", "boolean"];

/// Checks a schema-valid `feature-storage`: `required` names declared properties at every level,
/// and indexes name top-level scalar properties.
fn check_feature_storage(storage: &Value) -> Result<(), String> {
    for (name, collection) in object(storage, "collections")? {
        let record = collection.get("record").unwrap_or(&Value::Null);
        check_required_fields(record, &format!("collections.{name}.record"))?;
        let properties = object(record, "properties")?;
        for index in array(collection.get("indexes")) {
            let field = index.as_str().unwrap_or("");
            let kind = properties
                .get(field)
                .and_then(|schema| schema.get("type"))
                .and_then(Value::as_str);
            match kind {
                None => {
                    return Err(format!(
                        "collections.{name}.indexes: `{field}` is not a property"
                    ));
                }
                Some(kind) if !INDEXABLE_TYPES.contains(&kind) => {
                    return Err(format!(
                        "collections.{name}.indexes: `{field}` is a {kind}, not a string, integer or boolean"
                    ));
                }
                Some(_) => {}
            }
        }
    }
    Ok(())
}

/// Every `required` entry of a record or field schema, and of the schemas nested in it, names
/// one of its `properties`.
fn check_required_fields(schema: &Value, path: &str) -> Result<(), String> {
    let properties = schema.get("properties").and_then(Value::as_object);
    for field in array(schema.get("required")) {
        let field = field.as_str().unwrap_or("");
        if !properties.is_some_and(|properties| properties.contains_key(field)) {
            return Err(format!("{path}.required: `{field}` is not a property"));
        }
    }
    for (name, property) in properties.into_iter().flatten() {
        check_required_fields(property, &format!("{path}.properties.{name}"))?;
    }
    if let Some(items) = schema.get("items") {
        check_required_fields(items, &format!("{path}.items"))?;
    }
    Ok(())
}
