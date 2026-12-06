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
        /// Where the person goes after a save (ADR-0039).
        #[serde(default, skip_serializing_if = "Option::is_none")]
        done: Option<FormDone>,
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
        /// Required while shown and this holds (ADR-0037).
        #[serde(default, skip_serializing_if = "Option::is_none")]
        required_when: Option<Condition>,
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
        /// Required while shown and this holds (ADR-0037).
        #[serde(default, skip_serializing_if = "Option::is_none")]
        required_when: Option<Condition>,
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
        /// Required while shown and this holds (ADR-0037).
        #[serde(default, skip_serializing_if = "Option::is_none")]
        required_when: Option<Condition>,
    },
    /// Calendar date form field (ADR-0035).
    DateInput {
        /// Field name.
        name: String,
        /// Field label.
        label: String,
        /// Initial value: a `YYYY-MM-DD` string or a binding.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        value: Option<Expression>,
        /// Required while shown and this holds (ADR-0037).
        #[serde(default, skip_serializing_if = "Option::is_none")]
        required_when: Option<Condition>,
    },
    /// Date and time form field, an instant (ADR-0035).
    DateTimeInput {
        /// Field name.
        name: String,
        /// Field label.
        label: String,
        /// Initial value: a UTC instant string or a binding.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        value: Option<Expression>,
        /// Required while shown and this holds (ADR-0037).
        #[serde(default, skip_serializing_if = "Option::is_none")]
        required_when: Option<Condition>,
    },
    /// Amount of money in integer minor units (ADR-0035).
    MoneyInput {
        /// Field name.
        name: String,
        /// Field label.
        label: String,
        /// ISO 4217 currency code.
        currency: String,
        /// Smallest amount, in minor units.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        min: Option<i64>,
        /// Largest amount, in minor units.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        max: Option<i64>,
        /// Initial value: minor units or a binding.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        value: Option<Expression>,
        /// Required while shown and this holds (ADR-0037).
        #[serde(default, skip_serializing_if = "Option::is_none")]
        required_when: Option<Condition>,
    },
    /// Text of several lines (ADR-0035).
    TextArea {
        /// Field name.
        name: String,
        /// Field label.
        label: String,
        /// Most code points (2000 when absent).
        #[serde(default, skip_serializing_if = "Option::is_none")]
        max_length: Option<u32>,
        /// Initial value: a string or a binding.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        value: Option<Expression>,
        /// Required while shown and this holds (ADR-0037).
        #[serde(default, skip_serializing_if = "Option::is_none")]
        required_when: Option<Condition>,
    },
    /// Choice of one host entity among a resource's elements (ADR-0035).
    ReferenceSelect {
        /// Field name.
        name: String,
        /// Field label.
        label: String,
        /// The entity the ids name.
        entity: String,
        /// Where the entities come from.
        options: ReferenceOptions,
        /// Initial value: an id or a binding.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        value: Option<Expression>,
        /// Required while shown and this holds (ADR-0037).
        #[serde(default, skip_serializing_if = "Option::is_none")]
        required_when: Option<Condition>,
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
    /// Cards of a list query in columns by a string field, moved by declared transitions (page
    /// trees only, ADR-0038).
    Board {
        /// Board id, unique among the tree's forms, buttons and boards.
        id: String,
        /// Data key of the list query.
        source: String,
        /// The field the columns group by.
        field: String,
        /// The columns, in order.
        columns: Vec<super::ui_board::BoardColumn>,
        /// A card's title (`item.*` reads its record).
        title: Expression,
        /// A card's labelled values.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        fields: Option<Vec<KeyValueItem>>,
        /// A card's links.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        links: Option<Vec<super::ui_board::BoardLink>>,
        /// The transitions a card may make (absent: read only).
        #[serde(default, skip_serializing_if = "Option::is_none")]
        moves: Option<Vec<super::ui_board::BoardMove>>,
        /// Cards shown per column before the rest fold.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        column_limit: Option<u32>,
    },
    /// A host block in a region layout (ADR-0031): the host renders its own component with the
    /// region's context; the node carries the name only.
    HostBlock {
        /// The contract component.
        block: String,
    },
    /// One row of a region layout: 1-3 cells side by side (ADR-0031).
    Columns {
        /// The cells.
        children: Vec<UiNode>,
    },
    /// A tenant's profile of a host menu (ADR-0041): the only node of a menu tree.
    Menu {
        /// Top-level items in order.
        items: Vec<super::MenuItem>,
        /// Hidden links.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        hidden: Option<Vec<super::MenuRef>>,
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

/// Where the person goes after a form saved (ADR-0039): a page of the same feature on the same
/// surface, opened like a link, with a message shown there once.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct FormDone {
    /// Target page slug.
    pub page: String,
    /// Route context of the target: literals or bindings.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub context: Option<BTreeMap<String, Expression>>,
    /// Shown once on the target; `{field}` is the value the form sent for `field`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub message: Option<String>,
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
    /// How the value is presented (ADR-0035).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub format: Option<ValueFormat>,
    /// Shows the row only when this holds (ADR-0037).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub when: Option<Condition>,
}

/// Where a reference's entities come from: an array a `data.*` binding resolves to, and the
/// members of each element holding its id and its name.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ReferenceOptions {
    /// `data.*` binding to the array.
    pub items: Binding,
    /// Member holding an element's id.
    pub value: String,
    /// Member holding an element's name.
    pub label: String,
}

/// How a key-value row presents its value (ADR-0035).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(
    tag = "kind",
    rename_all = "camelCase",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
pub enum ValueFormat {
    /// A calendar date.
    Date,
    /// A UTC instant, shown in the viewer's time zone.
    DateTime,
    /// Text keeping its line breaks.
    LongText,
    /// Integer minor units of a currency.
    Money {
        /// ISO 4217 currency code.
        currency: String,
    },
    /// The label of a choice field's value (ADR-0035).
    Choice {
        /// Each value and how it reads.
        labels: BTreeMap<String, String>,
    },
    /// The name of the referenced entity.
    Reference {
        /// The entity the ids name.
        entity: String,
        /// Where the entities come from.
        options: ReferenceOptions,
    },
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
