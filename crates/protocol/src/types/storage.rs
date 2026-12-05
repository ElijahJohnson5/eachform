//! Feature storage.

use std::collections::BTreeMap;

use serde::{Deserialize, Serialize};
use serde_json::Number;

use super::WireDocument;
use crate::documents::Document;

/// Collections a feature stores records in (`feature-storage`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct FeatureStorage {
    /// Protocol major version (1).
    pub protocol: u32,
    /// Collections by name.
    pub collections: BTreeMap<String, CollectionDefinition>,
}

impl WireDocument for FeatureStorage {
    const DOCUMENT: Document = Document::FeatureStorage;
}

/// One feature storage collection.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CollectionDefinition {
    /// Collection schema version, starting at 1.
    pub version: u64,
    /// Semantic description.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
    /// Schema of a record body.
    pub record: RecordSchema,
    /// Indexed top-level scalar fields.
    pub indexes: Vec<String>,
    /// Largest canonical (RFC 8785) size of a record body in bytes.
    pub max_record_bytes: u32,
    /// Most records one tenant may create.
    pub max_records_per_tenant: u32,
    /// Page access class and anchor field (ADR-0016).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub access: Option<CollectionAccess>,
}

/// How pages reach a collection's records: the host's access class and the anchor field.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CollectionAccess {
    /// Access class name on the page surface.
    #[serde(rename = "class")]
    pub class_name: String,
    /// Required top-level string property linking a record to a host entity.
    pub anchor: String,
}

/// The `object` type name.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ObjectType {
    /// `"object"`.
    Object,
}

/// JSON Schema of a record body: a closed object.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RecordSchema {
    /// Dialect; the 2020-12 URI when present.
    #[serde(default, rename = "$schema", skip_serializing_if = "Option::is_none")]
    pub schema: Option<String>,
    /// Annotation.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
    /// Annotation.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
    /// Always `object`.
    #[serde(rename = "type")]
    pub kind: ObjectType,
    /// Always `false`.
    pub additional_properties: bool,
    /// Field schemas by name.
    pub properties: BTreeMap<String, FieldSchema>,
    /// Required fields.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub required: Option<Vec<String>>,
}

impl RecordSchema {
    /// Required field names (empty when `required` is absent).
    #[must_use]
    pub fn required_fields(&self) -> &[String] {
        self.required.as_deref().unwrap_or(&[])
    }
}

/// Schema of one record field, by type.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(
    tag = "type",
    rename_all = "camelCase",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
pub enum FieldSchema {
    /// A string.
    String {
        /// Annotation.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        title: Option<String>,
        /// Annotation.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        description: Option<String>,
        /// Allowed values.
        #[serde(default, rename = "enum", skip_serializing_if = "Option::is_none")]
        allowed: Option<Vec<String>>,
        /// The only allowed value.
        #[serde(default, rename = "const", skip_serializing_if = "Option::is_none")]
        constant: Option<String>,
        /// Fewest code points.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        min_length: Option<u32>,
        /// Most code points.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        max_length: Option<u32>,
        /// What the text means (ADR-0035).
        #[serde(default, skip_serializing_if = "Option::is_none")]
        kind: Option<StringKind>,
        /// The host entity a `reference` names.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        entity: Option<String>,
        // No `pattern`: the record schema subset has no regular-expression keyword (WP-P2R
        // finding 1; `protocol/README.md`, Feature storage). `deny_unknown_fields` refuses one.
    },
    /// A number.
    Number {
        /// Annotation.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        title: Option<String>,
        /// Annotation.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        description: Option<String>,
        /// Allowed values.
        #[serde(default, rename = "enum", skip_serializing_if = "Option::is_none")]
        allowed: Option<Vec<Number>>,
        /// The only allowed value.
        #[serde(default, rename = "const", skip_serializing_if = "Option::is_none")]
        constant: Option<Number>,
        /// Inclusive lower bound.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        minimum: Option<Number>,
        /// Inclusive upper bound.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        maximum: Option<Number>,
        /// Exclusive lower bound.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        exclusive_minimum: Option<Number>,
        /// Exclusive upper bound.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        exclusive_maximum: Option<Number>,
        /// Values are multiples of this.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        multiple_of: Option<Number>,
    },
    /// An integer.
    Integer {
        /// Annotation.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        title: Option<String>,
        /// Annotation.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        description: Option<String>,
        /// Allowed values.
        #[serde(default, rename = "enum", skip_serializing_if = "Option::is_none")]
        allowed: Option<Vec<Number>>,
        /// The only allowed value.
        #[serde(default, rename = "const", skip_serializing_if = "Option::is_none")]
        constant: Option<Number>,
        /// Inclusive lower bound.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        minimum: Option<Number>,
        /// Inclusive upper bound.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        maximum: Option<Number>,
        /// Exclusive lower bound.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        exclusive_minimum: Option<Number>,
        /// Exclusive upper bound.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        exclusive_maximum: Option<Number>,
        /// Values are multiples of this.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        multiple_of: Option<Number>,
        /// `money`: integer minor units of `currency` (ADR-0035).
        #[serde(default, skip_serializing_if = "Option::is_none")]
        kind: Option<IntegerKind>,
        /// ISO 4217 code of a `money` field.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        currency: Option<String>,
    },
    /// A boolean.
    Boolean {
        /// Annotation.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        title: Option<String>,
        /// Annotation.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        description: Option<String>,
        /// The only allowed value.
        #[serde(default, rename = "const", skip_serializing_if = "Option::is_none")]
        constant: Option<bool>,
    },
    /// An array of one item schema.
    Array {
        /// Annotation.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        title: Option<String>,
        /// Annotation.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        description: Option<String>,
        /// Schema of every item.
        items: Box<FieldSchema>,
        /// Fewest items.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        min_items: Option<u32>,
        /// Most items.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        max_items: Option<u32>,
        /// Items are distinct.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        unique_items: Option<bool>,
    },
    /// A nested closed object.
    Object {
        /// Annotation.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        title: Option<String>,
        /// Annotation.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        description: Option<String>,
        /// Always `false`.
        additional_properties: bool,
        /// Field schemas by name.
        properties: BTreeMap<String, FieldSchema>,
        /// Required fields.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        required: Option<Vec<String>>,
    },
}

/// What a string field's text means (ADR-0035).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum StringKind {
    /// A calendar date `YYYY-MM-DD`, with no time zone.
    Date,
    /// An instant, `YYYY-MM-DDTHH:MM:SS.sssZ` in UTC.
    DateTime,
    /// Text of several lines.
    LongText,
    /// The id of a host entity.
    Reference,
}

/// What an integer field's value means (ADR-0035).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum IntegerKind {
    /// Integer minor units of a currency.
    Money,
}

impl FieldSchema {
    /// The JSON Schema type name: `string`, `number`, `integer`, `boolean`, `array` or `object`.
    #[must_use]
    pub const fn type_name(&self) -> &'static str {
        match self {
            Self::String { .. } => "string",
            Self::Number { .. } => "number",
            Self::Integer { .. } => "integer",
            Self::Boolean { .. } => "boolean",
            Self::Array { .. } => "array",
            Self::Object { .. } => "object",
        }
    }
}
