//! UI tree checks: node, depth and source limits, forms, fields, lists and buttons.

use std::collections::BTreeSet;

use serde_json::{Map, Value};

use super::{
    MAX_BUTTONS, MAX_CONDITION_DEPTH, MAX_FORM_FIELDS, MAX_FORMS, MAX_RECORD_SOURCES,
    MAX_UI_TREE_DEPTH, MAX_UI_TREE_NODES, array, bind_path, object, same_json, str_of,
};
use super::{board, summary};
use crate::sequence;

/// The fields of the form being walked.
struct FormScope {
    id: String,
    fields: BTreeSet<String>,
}

struct TreeWalk<'a> {
    data: &'a Map<String, Value>,
    count: usize,
    forms: usize,
    buttons: usize,
    boards: usize,
    triggers: BTreeSet<String>,
    form: Option<FormScope>,
    in_list_item: bool,
    /// Aggregate measures (`<key>.<measure>`) a summary node already shows.
    summaries: BTreeSet<String>,
}

impl TreeWalk<'_> {
    /// A `data.<key>` binding names a declared key; `item.*` appears only inside list items.
    fn check_expression(&self, expression: Option<&Value>) -> Result<(), String> {
        let Some(path) = bind_path(expression) else {
            return Ok(());
        };
        let mut segments = path.split('.');
        match segments.next() {
            Some("data") => {
                let key = segments.next().unwrap_or("");
                if !self.data.contains_key(key) {
                    return Err(format!(
                        "binding `{path}` names undeclared data key `{key}`"
                    ));
                }
            }
            Some("item") if !self.in_list_item => {
                return Err(format!("binding `{path}` is outside a list item"));
            }
            _ => {}
        }
        Ok(())
    }

    fn check_condition(&self, condition: &Value, depth: usize) -> Result<(), String> {
        if depth > MAX_CONDITION_DEPTH {
            return Err(format!("condition nesting exceeds {MAX_CONDITION_DEPTH}"));
        }
        let Some(condition) = condition.as_object() else {
            return Ok(());
        };
        for (operator, operand) in condition {
            match operator.as_str() {
                "not" => self.check_condition(operand, depth + 1)?,
                "all" | "any" => {
                    for item in array(Some(operand)) {
                        self.check_condition(item, depth + 1)?;
                    }
                }
                "truthy" => self.check_expression(Some(operand))?,
                _ => {
                    for item in array(Some(operand)) {
                        self.check_expression(Some(item))?;
                    }
                }
            }
        }
        Ok(())
    }

    fn add_trigger(&mut self, id: &str) -> Result<(), String> {
        if self.triggers.insert(id.to_owned()) {
            Ok(())
        } else {
            Err(format!("form, button or board id `{id}` is used twice"))
        }
    }

    fn visit(&mut self, node: &Value, depth: usize) -> Result<(), String> {
        self.count += 1;
        if self.count > MAX_UI_TREE_NODES {
            return Err(format!("more than {MAX_UI_TREE_NODES} nodes"));
        }
        if depth > MAX_UI_TREE_DEPTH {
            return Err(format!("node depth exceeds {MAX_UI_TREE_DEPTH}"));
        }
        self.check_expression(node.get("value"))?;
        for item in array(node.get("items")) {
            self.check_expression(item.get("value"))?;
            self.check_expression(
                item.get("format")
                    .and_then(|format| format.get("options"))
                    .and_then(|options| options.get("items")),
            )?;
        }
        self.check_expression(node.get("options").and_then(|options| options.get("items")))?;
        match str_of(node, "type") {
            "when" => {
                if let Some(test) = node.get("test") {
                    self.check_condition(test, 1)?;
                }
            }
            "form" => return self.visit_form(node, depth),
            "checkbox" | "input" | "select" | "dateInput" | "dateTimeInput" | "moneyInput"
            | "textArea" | "referenceSelect" => self.visit_field(node)?,
            "list" => {
                if self.in_list_item {
                    return Err("lists cannot nest".to_owned());
                }
                self.check_expression(node.get("items"))?;
                self.in_list_item = true;
                self.visit(node.get("item").unwrap_or(&Value::Null), depth + 1)?;
                self.in_list_item = false;
                return Ok(());
            }
            "summary" => {
                if self.form.is_some() || self.in_list_item {
                    return Err("a summary cannot be inside a form or a list item".to_owned());
                }
                summary::check_summary_node(self.data, node, &mut self.summaries)?;
            }
            "board" => return self.visit_board(node),
            "link" => {
                if let Some(context) = node.get("context").and_then(Value::as_object) {
                    for value in context.values() {
                        self.check_expression(Some(value))?;
                    }
                }
            }
            "button" => {
                if self.form.is_some() {
                    return Err("a button cannot be inside a form".to_owned());
                }
                if self.in_list_item {
                    return Err("a button cannot be inside a list item".to_owned());
                }
                self.buttons += 1;
                if self.buttons > MAX_BUTTONS {
                    return Err(format!("more than {MAX_BUTTONS} buttons"));
                }
                self.add_trigger(str_of(node, "id"))?;
                if let Some(input) = node.get("input").and_then(Value::as_object) {
                    for value in input.values() {
                        self.check_expression(Some(value))?;
                    }
                }
            }
            _ => {}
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

    /// A board (ADR-0037): its cards read their record as `item.*`, like a list item.
    fn visit_board(&mut self, node: &Value) -> Result<(), String> {
        if self.form.is_some() || self.in_list_item {
            return Err("a board cannot be inside a form or a list item".to_owned());
        }
        self.boards += 1;
        if self.boards > board::MAX_BOARDS {
            return Err(format!("more than {} boards", board::MAX_BOARDS));
        }
        self.add_trigger(str_of(node, "id"))?;
        board::check_board_node(self.data, node)?;
        self.in_list_item = true;
        let result = self.check_card(node);
        self.in_list_item = false;
        result
    }

    /// A board card's title, values and link context.
    fn check_card(&self, node: &Value) -> Result<(), String> {
        self.check_expression(node.get("title"))?;
        for item in array(node.get("fields")) {
            self.check_expression(item.get("value"))?;
            self.check_expression(
                item.get("format")
                    .and_then(|format| format.get("options"))
                    .and_then(|options| options.get("items")),
            )?;
        }
        for link in array(node.get("links")) {
            if let Some(context) = link.get("context").and_then(Value::as_object) {
                for value in context.values() {
                    self.check_expression(Some(value))?;
                }
            }
        }
        Ok(())
    }

    fn visit_form(&mut self, node: &Value, depth: usize) -> Result<(), String> {
        if self.form.is_some() {
            return Err("forms cannot nest".to_owned());
        }
        if self.in_list_item {
            return Err("a form cannot be inside a list item".to_owned());
        }
        self.forms += 1;
        if self.forms > MAX_FORMS {
            return Err(format!("more than {MAX_FORMS} forms"));
        }
        let id = str_of(node, "id");
        self.add_trigger(id)?;
        self.form = Some(FormScope {
            id: id.to_owned(),
            fields: BTreeSet::new(),
        });
        for child in array(node.get("children")) {
            self.visit(child, depth + 1)?;
        }
        let fields = self.form.take().map(|form| form.fields).unwrap_or_default();
        let submit = node.get("submit").unwrap_or(&Value::Null);
        if submit.get("saveRecord").is_some() && submit.get("createRecord").is_some() {
            return Err(format!("form `{id}` both saves and creates a record"));
        }
        let set = submit
            .get("createRecord")
            .and_then(|create| create.get("set"))
            .and_then(Value::as_object);
        if let Some(field) = set
            .into_iter()
            .flat_map(Map::keys)
            .find(|field| fields.contains(field.as_str()))
        {
            return Err(format!(
                "form `{id}` sets `{field}`, which is also one of its fields"
            ));
        }
        if let Some(target) = submit.get("saveRecord") {
            let matches = self
                .data
                .values()
                .filter_map(|source| source.get("record"))
                .any(|record| same_json(record, target));
            if !matches {
                return Err(format!(
                    "form `{id}` saves a record that is not one of the tree's record sources"
                ));
            }
        }
        let input = submit
            .get("thenAction")
            .and_then(|action| action.get("input"))
            .and_then(Value::as_object);
        for value in input.into_iter().flat_map(Map::values) {
            check_form_binding(id, &fields, value)?;
        }
        if submit.get("steps").is_some() {
            sequence::check_form_steps(self.data, id, &fields, submit)?;
        }
        Ok(())
    }

    fn visit_field(&mut self, node: &Value) -> Result<(), String> {
        let name = str_of(node, "name");
        if self.in_list_item {
            return Err(format!("field `{name}` cannot be inside a list item"));
        }
        let Some(form) = self.form.as_mut() else {
            return Err(format!("field `{name}` is outside a form"));
        };
        if !form.fields.insert(name.to_owned()) {
            return Err(format!("form `{}` has two fields named `{name}`", form.id));
        }
        if form.fields.len() > MAX_FORM_FIELDS {
            return Err(format!(
                "form `{}` has more than {MAX_FORM_FIELDS} fields",
                form.id
            ));
        }
        if str_of(node, "type") == "select" {
            let mut values = BTreeSet::new();
            for option in array(node.get("options")) {
                if !values.insert(str_of(option, "value")) {
                    return Err(format!("select `{name}` repeats an option value"));
                }
            }
            if let Some(Value::String(value)) = node.get("value")
                && !values.contains(value.as_str())
            {
                return Err(format!(
                    "select `{name}` starts with a value that is not an option"
                ));
            }
        }
        let bound = |key: &str| node.get(key).and_then(Value::as_f64);
        if let (Some(min), Some(max)) = (bound("min"), bound("max"))
            && min > max
        {
            return Err(format!("input `{name}` has min > max"));
        }
        Ok(())
    }
}

/// A `form.<field>` binding names a field of form `id`.
pub(crate) fn check_form_binding(
    id: &str,
    fields: &BTreeSet<String>,
    value: &Value,
) -> Result<(), String> {
    if let Some(field) = bind_path(Some(value)).and_then(|path| path.strip_prefix("form."))
        && !fields.contains(field)
    {
        return Err(format!(
            "form `{id}` binds `form.{field}`, which is not one of its fields"
        ));
    }
    Ok(())
}

/// Checks a schema-valid `ui-tree`: node count and depth, condition depth, data keys, record
/// sources, forms, fields, lists and buttons (see the schema's description).
pub(super) fn check_ui_tree(tree: &Value) -> Result<(), String> {
    let data = object(tree, "data")?;
    let records = data
        .values()
        .filter(|source| source.get("record").is_some() || source.get("query").is_some());
    if records.count() > MAX_RECORD_SOURCES {
        return Err(format!(
            "more than {MAX_RECORD_SOURCES} record sources and queries"
        ));
    }
    summary::check_aggregates(data)?;
    let mut walk = TreeWalk {
        data,
        count: 0,
        forms: 0,
        buttons: 0,
        boards: 0,
        triggers: BTreeSet::new(),
        form: None,
        in_list_item: false,
        summaries: BTreeSet::new(),
    };
    walk.visit(tree.get("root").unwrap_or(&Value::Null), 1)
}
