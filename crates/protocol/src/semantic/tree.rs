//! UI tree checks: node, depth and source limits, forms, fields, lists and buttons.

use std::collections::BTreeSet;

use serde_json::{Map, Value};

use super::{
    MAX_BUTTONS, MAX_COMPUTATION_DEPTH, MAX_CONDITION_DEPTH, MAX_FORM_FIELDS, MAX_FORMS,
    MAX_RECORD_SOURCES, MAX_UI_TREE_DEPTH, MAX_UI_TREE_NODES, array, bind_path, object, same_json,
    str_of,
};
use super::{board, summary};
use crate::sequence;

/// The fields of the form being walked.
struct FormScope {
    id: String,
    fields: BTreeSet<String>,
    /// `form.<field>` reads that may name any field of the form (checked when it ends).
    reads: BTreeSet<String>,
}

/// Which `form.<field>` reads an expression may make (ADR-0037): none (outside forms, links,
/// buttons), only fields before it (a `when` test inside a form) or any field of the form
/// (displayed values, key-value `when`, `requiredWhen`).
#[derive(Clone, Copy, PartialEq, Eq)]
enum FormReads {
    None,
    Before,
    Any,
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
    /// A `data.<key>` binding names a declared key; `item.*` appears only inside list items;
    /// `form.<field>` only inside a form, as `reads` allows; computations nest at most
    /// [`MAX_COMPUTATION_DEPTH`] deep.
    fn check_expression(
        &mut self,
        expression: Option<&Value>,
        reads: FormReads,
    ) -> Result<(), String> {
        self.check_expression_at(expression, reads, 0)
    }

    fn check_expression_at(
        &mut self,
        expression: Option<&Value>,
        reads: FormReads,
        depth: usize,
    ) -> Result<(), String> {
        if let Some(computation) = expression
            .and_then(Value::as_object)
            .filter(|object| !object.contains_key("bind"))
        {
            if depth + 1 > MAX_COMPUTATION_DEPTH {
                return Err(format!(
                    "computation nesting exceeds {MAX_COMPUTATION_DEPTH}"
                ));
            }
            for operand in computation.values() {
                match operand.as_array() {
                    Some(items) => {
                        for item in items {
                            self.check_expression_at(Some(item), reads, depth + 1)?;
                        }
                    }
                    None => self.check_expression_at(Some(operand), reads, depth + 1)?,
                }
            }
            return Ok(());
        }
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
            Some("form") => {
                let field = segments.next().unwrap_or("");
                self.check_form_read(path, field, reads)?;
            }
            _ => {}
        }
        Ok(())
    }

    /// A `form.<field>` read in an expression (ADR-0037).
    fn check_form_read(&mut self, path: &str, field: &str, reads: FormReads) -> Result<(), String> {
        let Some(form) = self.form.as_mut().filter(|_| reads != FormReads::None) else {
            return Err(format!(
                "binding `{path}` is outside a form's fields and displays"
            ));
        };
        if reads == FormReads::Any {
            form.reads.insert(field.to_owned());
        } else if !form.fields.contains(field) {
            return Err(format!(
                "a `when` test in form `{}` binds `{path}`, which is not a field before it",
                form.id
            ));
        }
        Ok(())
    }

    fn check_condition(
        &mut self,
        condition: &Value,
        depth: usize,
        reads: FormReads,
    ) -> Result<(), String> {
        if depth > MAX_CONDITION_DEPTH {
            return Err(format!("condition nesting exceeds {MAX_CONDITION_DEPTH}"));
        }
        let Some(condition) = condition.as_object() else {
            return Ok(());
        };
        for (operator, operand) in condition {
            match operator.as_str() {
                "not" => self.check_condition(operand, depth + 1, reads)?,
                "all" | "any" => {
                    for item in array(Some(operand)) {
                        self.check_condition(item, depth + 1, reads)?;
                    }
                }
                "truthy" => self.check_expression(Some(operand), reads)?,
                _ => {
                    for item in array(Some(operand)) {
                        self.check_expression(Some(item), reads)?;
                    }
                }
            }
        }
        Ok(())
    }

    /// `form.*` reads a condition here may make: `inside` a form, else none.
    fn reads_in_form(&self, inside: FormReads) -> FormReads {
        if self.form.is_some() {
            inside
        } else {
            FormReads::None
        }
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
        self.check_expression(node.get("value"), FormReads::Any)?;
        for item in array(node.get("items")) {
            self.check_expression(item.get("value"), FormReads::Any)?;
            if let Some(when) = item.get("when") {
                let reads = self.reads_in_form(FormReads::Any);
                self.check_condition(when, 1, reads)?;
            }
            self.check_expression(
                item.get("format")
                    .and_then(|format| format.get("options"))
                    .and_then(|options| options.get("items")),
                FormReads::Any,
            )?;
        }
        self.check_expression(
            node.get("options").and_then(|options| options.get("items")),
            FormReads::Any,
        )?;
        match str_of(node, "type") {
            "when" => {
                if let Some(test) = node.get("test") {
                    let reads = self.reads_in_form(FormReads::Before);
                    self.check_condition(test, 1, reads)?;
                }
            }
            "form" => return self.visit_form(node, depth),
            "checkbox" | "input" | "select" | "dateInput" | "dateTimeInput" | "moneyInput"
            | "textArea" | "referenceSelect" => self.visit_field(node)?,
            "list" => {
                if self.in_list_item {
                    return Err("lists cannot nest".to_owned());
                }
                self.check_expression(node.get("items"), FormReads::Any)?;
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
                        self.check_expression(Some(value), FormReads::None)?;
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
                        self.check_expression(Some(value), FormReads::None)?;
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

    /// A board (ADR-0038): its cards read their record as `item.*`, like a list item.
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
    fn check_card(&mut self, node: &Value) -> Result<(), String> {
        self.check_expression(node.get("title"), FormReads::None)?;
        for item in array(node.get("fields")) {
            self.check_expression(item.get("value"), FormReads::None)?;
            self.check_expression(
                item.get("format")
                    .and_then(|format| format.get("options"))
                    .and_then(|options| options.get("items")),
                FormReads::None,
            )?;
        }
        for link in array(node.get("links")) {
            if let Some(context) = link.get("context").and_then(Value::as_object) {
                for value in context.values() {
                    self.check_expression(Some(value), FormReads::None)?;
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
            reads: BTreeSet::new(),
        });
        for child in array(node.get("children")) {
            self.visit(child, depth + 1)?;
        }
        let (fields, reads) = self
            .form
            .take()
            .map(|form| (form.fields, form.reads))
            .unwrap_or_default();
        if let Some(field) = reads.iter().find(|field| !fields.contains(field.as_str())) {
            return Err(format!(
                "form `{id}` binds `form.{field}`, which is not one of its fields"
            ));
        }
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
        // Where a save leads (ADR-0039): its context like a link's, its message's `{field}`s
        // fields of this form.
        if let Some(done) = node.get("done") {
            let context = done.get("context").and_then(Value::as_object);
            for value in context.into_iter().flat_map(Map::values) {
                self.check_expression(Some(value), FormReads::None)?;
            }
            let message = done.get("message").and_then(Value::as_str).unwrap_or("");
            if let Some(field) = message_fields(message)
                .into_iter()
                .find(|field| !fields.contains(*field))
            {
                return Err(format!(
                    "form `{id}` says `{{{field}}}` after a save, which is not one of its fields"
                ));
            }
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
        if let Some(required_when) = node.get("requiredWhen") {
            self.check_condition(required_when, 1, FormReads::Any)?;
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

/// The fields a form's after-save message names (ADR-0039): each `{name}` whose name is a field
/// name (`[a-z][A-Za-z0-9]*`); any other brace is text.
#[must_use]
pub(crate) fn message_fields(message: &str) -> Vec<&str> {
    let mut out = Vec::new();
    let mut rest = message;
    while let Some(open) = rest.find('{') {
        let after = &rest[open + 1..];
        let Some(close) = after.find('}') else {
            break;
        };
        let name = &after[..close];
        let mut chars = name.chars();
        let is_field = chars.next().is_some_and(|first| first.is_ascii_lowercase())
            && chars.all(|c| c.is_ascii_alphanumeric());
        if is_field {
            out.push(name);
            rest = &after[close + 1..];
        } else {
            rest = after;
        }
    }
    out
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
    let root = tree.get("root").unwrap_or(&Value::Null);
    walk.visit(root, 1)?;
    super::region::check_region_layout(root)?;
    super::menu::check_menu_tree_shape(tree)
}
