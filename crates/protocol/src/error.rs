//! Errors with the pipeline stage that rejected a document.

use std::fmt;

/// Pipeline stage at which a wire document was rejected.
///
/// The stages run in this order and the TypeScript package reports the same stage for the same
/// input; the shared fixtures assert that.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum Stage {
    /// Raw bytes exceed the document's size or nesting-depth limit (checked before parsing).
    Limits,
    /// Not I-JSON text: invalid UTF-8, syntax error, lone surrogate, number out of range.
    Parse,
    /// Parsed value does not satisfy the document's JSON Schema.
    Schema,
    /// Schema-valid but cross-references are inconsistent (e.g. an unknown schema key).
    Semantic,
    /// Schema-valid value did not fit the Rust type. Indicates a bug in this crate.
    Decode,
}

impl Stage {
    /// Stable lower-case name, identical to the TypeScript `Stage` strings.
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Limits => "limits",
            Self::Parse => "parse",
            Self::Schema => "schema",
            Self::Semantic => "semantic",
            Self::Decode => "decode",
        }
    }
}

impl fmt::Display for Stage {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.as_str())
    }
}

/// A wire document was rejected.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ProtocolError {
    stage: Stage,
    message: String,
    /// JSON Pointers of the rejected instances (schema stage), without their values.
    locations: Vec<String>,
}

impl ProtocolError {
    pub(crate) fn new(stage: Stage, message: impl Into<String>) -> Self {
        Self {
            stage,
            message: message.into(),
            locations: Vec::new(),
        }
    }

    pub(crate) fn with_locations(mut self, locations: Vec<String>) -> Self {
        self.locations = locations;
        self
    }

    /// The same rejection without any value from the document: the stage and, for the schema
    /// stage, the JSON Pointers of the rejected instances. Use it for documents that hold
    /// secrets (private key files): schema and parse messages may quote the offending value.
    #[must_use]
    pub fn redacted(&self) -> Self {
        let message = if self.locations.is_empty() {
            "details withheld (the document holds secrets)".to_owned()
        } else {
            format!(
                "invalid value at {} (details withheld: the document holds secrets)",
                self.locations.join(", ")
            )
        };
        Self {
            stage: self.stage,
            message,
            locations: self.locations.clone(),
        }
    }

    /// Stage that rejected the document.
    #[must_use]
    pub const fn stage(&self) -> Stage {
        self.stage
    }

    /// Human-readable detail. Not stable; do not match on it.
    #[must_use]
    pub fn message(&self) -> &str {
        &self.message
    }
}

impl fmt::Display for ProtocolError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "{}: {}", self.stage, self.message)
    }
}

impl std::error::Error for ProtocolError {}
