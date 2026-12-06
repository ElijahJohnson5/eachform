//! Which fields of a form are shown and which are required (ADR-0037), as
//! `packages/protocol/src/form-rules.ts` computes them for the renderer (as someone types), the
//! live preview and the TS host SDK (on submit).
//!
//! A form is walked in document order. A `when` node evaluates its test with the `form.*`
//! values of the fields before it; the fields in a branch that is not shown are hidden and
//! count as empty (`null`) for everything after them. A shown field's value is whatever the
//! caller says it is (the host SDK: the checked submitted value). After the walk, a shown field
//! whose `requiredWhen` holds over all the shown values is required.

use serde_json::{Map, Value};

use super::eval::{EvalScope, test};
use crate::{Condition, UiNode};

/// The result of [`walk_form_rules`].
#[derive(Debug, Clone, Default, PartialEq)]
pub struct FormRules {
    /// Names of the fields that are shown, in document order.
    pub shown: Vec<String>,
    /// Names of the fields that are hidden (in a branch that is not shown), each once, in
    /// document order (the iteration order of the TS `Set`).
    pub hidden: Vec<String>,
    /// Shown fields that must have a value now (their `requiredWhen` holds), each once, in
    /// document order.
    pub required: Vec<String>,
    /// `form.*` as conditions and displays read it: shown fields' values, hidden ones `null`.
    pub values: Map<String, Value>,
}

/// The name and `requiredWhen` of a form field node (`checkbox`, `input`, `select` and the
/// ADR-0035 kinds); `None` for any other node.
#[must_use]
pub fn form_field(node: &UiNode) -> Option<(&str, Option<&Condition>)> {
    match node {
        UiNode::Checkbox {
            name,
            required_when,
            ..
        }
        | UiNode::Input {
            name,
            required_when,
            ..
        }
        | UiNode::Select {
            name,
            required_when,
            ..
        }
        | UiNode::DateInput {
            name,
            required_when,
            ..
        }
        | UiNode::DateTimeInput {
            name,
            required_when,
            ..
        }
        | UiNode::MoneyInput {
            name,
            required_when,
            ..
        }
        | UiNode::TextArea {
            name,
            required_when,
            ..
        }
        | UiNode::ReferenceSelect {
            name,
            required_when,
            ..
        } => Some((name, required_when.as_ref())),
        _ => None,
    }
}

/// Adds `name` unless it is there already, as `Set.prototype.add` does.
fn insert_once(names: &mut Vec<String>, name: &str) {
    if !names.iter().any(|known| known == name) {
        names.push(name.to_owned());
    }
}

struct Walk<'n, 's, 'a, F> {
    base: &'s EvalScope<'a>,
    value_of: F,
    rules: FormRules,
    fields: Vec<(&'n str, Option<&'n Condition>)>,
}

impl<'n, F: FnMut(&UiNode) -> Value> Walk<'n, '_, '_, F> {
    fn node(&mut self, node: &'n UiNode, visible: bool) {
        if let Some((name, required_when)) = form_field(node) {
            if visible {
                self.rules.shown.push(name.to_owned());
                self.fields.push((name, required_when));
                let value = (self.value_of)(node);
                self.rules.values.insert(name.to_owned(), value);
            } else {
                insert_once(&mut self.rules.hidden, name);
                self.rules.values.insert(name.to_owned(), Value::Null);
            }
            return;
        }
        match node {
            UiNode::Stack { children, .. } => {
                for child in children {
                    self.node(child, visible);
                }
            }
            UiNode::When {
                test: condition,
                then,
                otherwise,
            } => {
                let holds = visible && {
                    let scope = self.base.clone().with_form(&self.rules.values);
                    test(condition, &scope)
                };
                self.node(then, visible && holds);
                if let Some(otherwise) = otherwise {
                    self.node(otherwise, visible && !holds);
                }
            }
            // Display nodes hold no fields; lists, forms and buttons cannot be inside a form.
            _ => {}
        }
    }
}

/// Walks a form's children. `base` holds `data`, `slot` and `now` (never `form`: the walk
/// builds it); `value_of` gives a shown field's current value (`null` when empty).
pub fn walk_form_rules<F: FnMut(&UiNode) -> Value>(
    children: &[UiNode],
    base: &EvalScope<'_>,
    value_of: F,
) -> FormRules {
    let mut walk = Walk {
        base,
        value_of,
        rules: FormRules::default(),
        fields: Vec::new(),
    };
    for child in children {
        walk.node(child, true);
    }
    let Walk {
        mut rules, fields, ..
    } = walk;
    let scope = base.clone().with_form(&rules.values);
    let mut required = Vec::new();
    for (name, required_when) in fields {
        if required_when.is_some_and(|condition| test(condition, &scope)) {
            insert_once(&mut required, name);
        }
    }
    rules.required = required;
    rules
}
