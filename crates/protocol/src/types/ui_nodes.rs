//! UI tree nodes and their options.

use std::collections::BTreeMap;

use serde::{Deserialize, Serialize};
use serde_json::Number;

use super::ui_tree::{Binding, Condition, Expression, RecordLocator};

/// One UI node.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(
    tag = "type",
    rename_all = "camelCase",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
pub enum UiNode {
    /// Vertical stack.
    Stack {
        /// Child nodes.
        children: Vec<UiNode>,
        /// Spacing between children.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        gap: Option<StackGap>,
    },
    /// Plain text.
    Text {
        /// Text value.
        value: Expression,
        /// Emphasis.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        tone: Option<TextTone>,
    },
    /// Short status label.
    Badge {
        /// Label value.
        value: Expression,
        /// Colour role.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        tone: Option<BadgeTone>,
    },
    /// Callout.
    Alert {
        /// Colour role.
        tone: AlertTone,
        /// Body text.
        body: String,
        /// Title text.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        title: Option<String>,
    },
    /// Labelled values.
    KeyValue {
        /// Rows.
        items: Vec<KeyValueItem>,
    },
    /// Conditional.
    When {
        /// Test.
        test: Condition,
        /// Rendered when the test holds.
        then: Box<UiNode>,
        /// Rendered otherwise.
        #[serde(default, rename = "else", skip_serializing_if = "Option::is_none")]
        otherwise: Option<Box<UiNode>>,
    },
    /// Form whose fields are among its descendants.
    Form {
        /// Form id, unique among the tree's forms and buttons.
        id: String,
        /// What submitting does.
        submit: FormSubmit,
        /// Child nodes.
        children: Vec<UiNode>,
        /// Label of the submit control.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        submit_label: Option<String>,
    },
    /// Boolean form field.
    Checkbox {
        /// Field name.
        name: String,
        /// Field label.
        label: String,
        /// Initial value: `true`/`false` or a binding.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        value: Option<Expression>,
    },
    /// Text or number form field.
    Input {
        /// Field name.
        name: String,
        /// Field label.
        label: String,
        /// Text or number.
        input_type: InputType,
        /// Most code points (text only; 500 when absent).
        #[serde(default, skip_serializing_if = "Option::is_none")]
        max_length: Option<u32>,
        /// Smallest value (number only).
        #[serde(default, skip_serializing_if = "Option::is_none")]
        min: Option<Number>,
        /// Largest value (number only).
        #[serde(default, skip_serializing_if = "Option::is_none")]
        max: Option<Number>,
        /// Initial value: a literal of the input's type or a binding.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        value: Option<Expression>,
    },
    /// Choice of one option.
    Select {
        /// Field name.
        name: String,
        /// Field label.
        label: String,
        /// Options, values unique.
        options: Vec<SelectOption>,
        /// Initial value: an option value or a binding.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        value: Option<Expression>,
    },
    /// Repeats `item` for each element of an array.
    List {
        /// Binding to the array.
        items: Binding,
        /// Rendered per element; `item.*` reads the element.
        item: Box<UiNode>,
    },
    /// Host action trigger.
    Button {
        /// Button id, unique among the tree's forms and buttons.
        id: String,
        /// Button label.
        label: String,
        /// Host action name.
        action: String,
        /// Action input: literals or `data.*`/`slot.*` bindings.
        input: BTreeMap<String, Expression>,
        /// Confirmation question.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        confirm: Option<String>,
    },
    /// Link to another page of the same feature (page trees only).
    Link {
        /// Link text.
        label: String,
        /// Target page slug.
        page: String,
        /// Route context of the target: literals or bindings.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        context: Option<BTreeMap<String, Expression>>,
    },
    /// At-a-glance numbers of an aggregate query (page trees only, ADR-0036).
    Summary {
        /// Data key of the aggregate query.
        source: String,
        /// Labelled numbers.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        tiles: Option<Vec<super::ui_summary::SummaryTile>>,
        /// Labelled breakdowns.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        groups: Option<Vec<super::ui_summary::SummaryGroup>>,
    },
}

/// What submitting a form does: write or create the record, then call the action.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct FormSubmit {
    /// Record to write; equal to one of the tree's record sources.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub save_record: Option<RecordLocator>,
    /// Record to create with a server-generated id (page trees only).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub create_record: Option<CreateRecord>,
    /// Host action to call afterwards.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub then_action: Option<ThenAction>,
    /// An ordered action sequence instead of the above (page trees only, ADR-0018).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub steps: Option<Vec<crate::sequence::SubmitStep>>,
}

/// A record a form creates: the form's values plus `set`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CreateRecord {
    /// Collection name.
    pub collection: String,
    /// Values not taken from the form: literals or `slot.*` bindings.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub set: Option<BTreeMap<String, Expression>>,
}

/// Host action called when a form is submitted.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ThenAction {
    /// Host action name.
    pub name: String,
    /// Action input: literals, `slot.*` bindings or `form.<field>` values.
    pub input: BTreeMap<String, Expression>,
}

/// Kind of an `input` node.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum InputType {
    /// Single-line text.
    Text,
    /// Number.
    Number,
}

/// One option of a `select` node.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SelectOption {
    /// Submitted value.
    pub value: String,
    /// Shown label.
    pub label: String,
}

/// One row of a `keyValue` node.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct KeyValueItem {
    /// Row label.
    pub label: String,
    /// Row value.
    pub value: Expression,
}

/// Spacing of a stack.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum StackGap {
    /// Small.
    Sm,
    /// Medium.
    Md,
    /// Large.
    Lg,
}

/// Emphasis of a text node.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum TextTone {
    /// Normal text.
    Default,
    /// De-emphasized.
    Muted,
    /// Emphasized.
    Strong,
}

/// Colour role of a badge.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum BadgeTone {
    /// Neutral.
    Neutral,
    /// Success.
    Success,
    /// Warning.
    Warning,
    /// Danger.
    Danger,
}

/// Colour role of an alert.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum AlertTone {
    /// Information.
    Info,
    /// Success.
    Success,
    /// Warning.
    Warning,
    /// Danger.
    Danger,
}
