//! Field kind checks of record schemas (ADR-0035): a `kind` comes with exactly its own keywords.

use serde_json::Value;

use super::str_of;

/// Keywords no kinded field has (its kind fixes the values).
const NO_CHOICE: [&str; 2] = ["enum", "const"];

/// Checks the field kinds of a record or field schema and of the schemas nested in it:
/// `entity` exactly with `reference`, `currency` exactly with `money`, no `enum` or `const` with
/// any kind, no length bounds on `date` and `dateTime`, no `multipleOf` on `money`.
pub(super) fn check_field_kinds(schema: &Value, path: &str) -> Result<(), String> {
    let kind = schema.get("kind").and_then(Value::as_str);
    let has = |keyword: &str| schema.get(keyword).is_some();
    if has("entity") != (kind == Some("reference")) {
        return Err(format!(
            "{path}: `entity` comes exactly with kind `reference`"
        ));
    }
    if has("currency") != (kind == Some("money")) {
        return Err(format!(
            "{path}: `currency` comes exactly with kind `money`"
        ));
    }
    if let Some(kind) = kind {
        if let Some(keyword) = NO_CHOICE.iter().find(|keyword| has(keyword)) {
            return Err(format!("{path}: a `{kind}` field has no `{keyword}`"));
        }
        let fixed_shape = kind == "date" || kind == "dateTime";
        if fixed_shape && (has("minLength") || has("maxLength")) {
            return Err(format!("{path}: a `{kind}` field has no length bounds"));
        }
        if kind == "money" && has("multipleOf") {
            return Err(format!("{path}: a `money` field has no `multipleOf`"));
        }
    }
    if let Some(properties) = schema.get("properties").and_then(Value::as_object) {
        for (name, property) in properties {
            check_field_kinds(property, &format!("{path}.properties.{name}"))?;
        }
    }
    if let Some(items) = schema.get("items")
        && str_of(schema, "type") == "array"
    {
        check_field_kinds(items, &format!("{path}.items"))?;
    }
    Ok(())
}
