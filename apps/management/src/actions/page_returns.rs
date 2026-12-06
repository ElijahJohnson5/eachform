//! Where a page's forms go after they saved (ADR-0039): each form's `done` page and message, in
//! tree order, so a review can say when that changes.

use serde_json::{Value, json};

/// `[{ "page": <slug>, "message": <text or null> }]` for each form of `tree` with a `done`.
pub fn form_returns(tree: &Value) -> Vec<Value> {
    let mut out = Vec::new();
    collect(&tree["root"], &mut out);
    out
}

fn collect(node: &Value, out: &mut Vec<Value>) {
    match node {
        Value::Array(items) => items.iter().for_each(|item| collect(item, out)),
        Value::Object(members) => {
            if members.get("type").and_then(Value::as_str) == Some("form")
                && let Some(done) = members.get("done")
            {
                out.push(json!({ "page": done["page"], "message": done["message"] }));
            }
            members.values().for_each(|child| collect(child, out));
        }
        _ => {}
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn lists_each_form_return_in_tree_order() {
        let tree = json!({ "root": { "type": "stack", "children": [
            { "type": "form", "id": "a", "done": { "page": "equipment", "message": "Added {name}" } },
            { "type": "form", "id": "b" },
            { "type": "form", "id": "c", "done": { "page": "jobs" } },
        ] } });
        assert_eq!(
            form_returns(&tree),
            vec![
                json!({ "page": "equipment", "message": "Added {name}" }),
                json!({ "page": "jobs", "message": null }),
            ]
        );
    }
}
