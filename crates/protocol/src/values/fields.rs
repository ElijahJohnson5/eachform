//! Values of the field kinds (ADR-0035) as the host SDK checks them: a submitted form value
//! against its field ([`kind_value_problem`]), a stored record value against its field's `kind`
//! ([`stored_kind_problem`]) and a reference field's options ([`reference_choices`]). Mirrors
//! `packages/protocol/src/field-values.ts`, which the React renderer runs on the same values.

use serde::{Deserialize, Serialize};
use serde_json::Value;

use super::dates::{is_calendar_date, is_utc_instant};
use super::eval::{EvalValue, js_number};
use super::money::format_money;
use crate::UiNode;

/// Most characters a text area accepts when its node says nothing.
pub const DEFAULT_TEXT_AREA_LENGTH: u32 = 2000;

/// Most options a reference field offers (the elements a list renders at most).
pub const MAX_REFERENCE_CHOICES: usize = 100;

/// Messages of the shared checks (plain English; renderers may localize), as `VALUE_TEXT`.
pub mod value_text {
    /// A date field without a calendar date.
    pub const DATE: &str = "Enter a date.";
    /// A date-time field without a UTC instant.
    pub const DATE_TIME: &str = "Enter a date and time.";
    /// A money field without an integer of minor units.
    pub const AMOUNT: &str = "Enter an amount.";
    /// A text area without text.
    pub const TEXT: &str = "Enter text.";
    /// A reference field whose value is not an option.
    pub const CHOOSE: &str = "Choose one of the options.";
    /// A required field without a value.
    pub const REQUIRED: &str = "This field is required.";

    /// More decimals than a currency has.
    #[must_use]
    pub fn decimals(digits: u32) -> String {
        if digits == 0 {
            "Enter a whole amount.".to_owned()
        } else {
            format!("Use at most {digits} decimal places.")
        }
    }

    /// Below a minimum (`text` is the formatted minimum).
    #[must_use]
    pub fn at_least(text: &str) -> String {
        format!("Enter {text} or more.")
    }

    /// Above a maximum (`text` is the formatted maximum).
    #[must_use]
    pub fn at_most(text: &str) -> String {
        format!("Enter {text} or less.")
    }

    /// Longer than a text limit.
    #[must_use]
    pub fn too_long(max: u32) -> String {
        format!("Use at most {max} characters.")
    }
}

/// The ADR-0035 form field node types and what a check needs of each (`KindFieldSpec`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(
    tag = "type",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum KindFieldSpec {
    /// A calendar date.
    DateInput,
    /// A UTC instant.
    DateTimeInput,
    /// Integer minor units of `currency`, within `min` and `max`.
    MoneyInput {
        /// ISO 4217 code.
        currency: String,
        /// Smallest amount, in minor units.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        min: Option<i64>,
        /// Largest amount, in minor units.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        max: Option<i64>,
    },
    /// Text of at most `max_length` code points ([`DEFAULT_TEXT_AREA_LENGTH`] when absent).
    TextArea {
        /// Most code points.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        max_length: Option<u32>,
    },
    /// One of the options the server resolved.
    ReferenceSelect,
}

impl KindFieldSpec {
    /// The spec of a field kind node (`dateInput`, `dateTimeInput`, `moneyInput`, `textArea`,
    /// `referenceSelect`); `None` for any other node.
    #[must_use]
    pub fn from_node(node: &UiNode) -> Option<Self> {
        match node {
            UiNode::DateInput { .. } => Some(Self::DateInput),
            UiNode::DateTimeInput { .. } => Some(Self::DateTimeInput),
            UiNode::MoneyInput {
                currency, min, max, ..
            } => Some(Self::MoneyInput {
                currency: currency.clone(),
                min: *min,
                max: *max,
            }),
            UiNode::TextArea { max_length, .. } => Some(Self::TextArea {
                max_length: *max_length,
            }),
            UiNode::ReferenceSelect { .. } => Some(Self::ReferenceSelect),
            _ => None,
        }
    }
}

/// One option of a reference field: an entity id and its name.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ReferenceChoice {
    /// The entity id.
    pub value: String,
    /// What it reads as.
    pub label: String,
}

/// The options of a reference field: the elements of `items` (an array from a resource) whose
/// `value_key` member is a non-empty string, labelled by their `label_key` member (the id when
/// it is not a non-empty string), first occurrence of each id, among the first
/// [`MAX_REFERENCE_CHOICES`] elements. Anything but an array has no options.
#[must_use]
pub fn reference_choices(
    items: EvalValue<'_>,
    value_key: &str,
    label_key: &str,
) -> Vec<ReferenceChoice> {
    let EvalValue::Array(items) = items else {
        return Vec::new();
    };
    let mut out: Vec<ReferenceChoice> = Vec::new();
    for item in items.iter().take(MAX_REFERENCE_CHOICES) {
        let Value::Object(item) = item else {
            continue;
        };
        let Some(value) = item.get(value_key).and_then(Value::as_str) else {
            continue;
        };
        if value.is_empty() || out.iter().any(|choice| choice.value == value) {
            continue;
        }
        let label = item
            .get(label_key)
            .and_then(Value::as_str)
            .filter(|label| !label.is_empty())
            .unwrap_or(value);
        out.push(ReferenceChoice {
            value: value.to_owned(),
            label: label.to_owned(),
        });
    }
    out
}

/// `Number.isSafeInteger`: an integral double within ±(2^53 − 1), as an integer.
fn safe_integer(value: Option<&Value>) -> Option<i64> {
    let Some(Value::Number(number)) = value else {
        return None;
    };
    let number = js_number(number);
    #[allow(clippy::cast_precision_loss)]
    let limit = crate::MAX_SAFE_INTEGER as f64;
    #[allow(clippy::cast_possible_truncation)]
    let integer = number as i64;
    (number.fract() == 0.0 && number.abs() <= limit).then_some(integer)
}

/// Why `value` (as submitted: a string, an integer or nothing) does not fit an ADR-0035 field;
/// `None` when it does. `choices` are a reference field's options as the server resolved them.
///
/// Money limits are written in en-US (`Enter $1.00 or more.`): the TS SDK writes them in the
/// host process's default locale, which the conformance cases fix to en-US.
#[must_use]
pub fn kind_value_problem(
    field: &KindFieldSpec,
    value: Option<&Value>,
    choices: &[ReferenceChoice],
) -> Option<String> {
    let text = value.and_then(Value::as_str);
    match field {
        KindFieldSpec::DateInput => {
            (!text.is_some_and(is_calendar_date)).then(|| value_text::DATE.to_owned())
        }
        KindFieldSpec::DateTimeInput => {
            (!text.is_some_and(is_utc_instant)).then(|| value_text::DATE_TIME.to_owned())
        }
        KindFieldSpec::MoneyInput { currency, min, max } => {
            let Some(amount) = safe_integer(value) else {
                return Some(value_text::AMOUNT.to_owned());
            };
            if let Some(min) = min.filter(|min| amount < *min) {
                return Some(value_text::at_least(&format_money(min, currency)));
            }
            if let Some(max) = max.filter(|max| amount > *max) {
                return Some(value_text::at_most(&format_money(max, currency)));
            }
            None
        }
        KindFieldSpec::TextArea { max_length } => {
            let Some(text) = text else {
                return Some(value_text::TEXT.to_owned());
            };
            let max = max_length.unwrap_or(DEFAULT_TEXT_AREA_LENGTH);
            let too_long = usize::try_from(max).is_ok_and(|max| text.chars().count() > max);
            too_long.then(|| value_text::too_long(max))
        }
        KindFieldSpec::ReferenceSelect => {
            let offered =
                text.is_some_and(|text| choices.iter().any(|choice| choice.value == text));
            (!offered).then(|| value_text::CHOOSE.to_owned())
        }
    }
}

/// Why a stored value does not fit its record field's `kind` (the checks JSON Schema cannot
/// express without a regular expression): a `date` that is not a calendar date, a `dateTime`
/// that is not a UTC instant. `None` for any other field or a fitting value. `schema` is the
/// record schema's property; `value` is `None` for no value.
#[must_use]
pub fn stored_kind_problem(schema: &Value, value: Option<&Value>) -> Option<&'static str> {
    let text = value.and_then(Value::as_str);
    match schema.get("kind").and_then(Value::as_str) {
        Some("date") if !text.is_some_and(is_calendar_date) => {
            Some("is not a calendar date (YYYY-MM-DD)")
        }
        Some("dateTime") if !text.is_some_and(is_utc_instant) => {
            Some("is not a UTC instant (YYYY-MM-DDTHH:MM:SS.sssZ)")
        }
        _ => None,
    }
}
