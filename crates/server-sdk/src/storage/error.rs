//! Feature storage errors (`packages/server-sdk/src/storage/errors.ts`).

use std::fmt;

use super::record::FeatureRecord;

/// A stable storage error code.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum StorageErrorCode {
    InvalidDeclaration,
    IncompatibleSchema,
    CollectionNotDeclared,
    CollectionNotGranted,
    InvalidContext,
    InvalidId,
    InvalidRecord,
    RecordTooLarge,
    InvalidQuery,
    Conflict,
    RecordLimit,
    Busy,
    CorruptRecord,
    /// The adapter failed (a backend error, not a storage decision).
    Backend,
}

impl StorageErrorCode {
    pub(crate) const fn as_str(self) -> &'static str {
        match self {
            Self::InvalidDeclaration => "invalid_declaration",
            Self::IncompatibleSchema => "incompatible_schema",
            Self::CollectionNotDeclared => "collection_not_declared",
            Self::CollectionNotGranted => "collection_not_granted",
            Self::InvalidContext => "invalid_context",
            Self::InvalidId => "invalid_id",
            Self::InvalidRecord => "invalid_record",
            Self::RecordTooLarge => "record_too_large",
            Self::InvalidQuery => "invalid_query",
            Self::Conflict => "conflict",
            Self::RecordLimit => "record_limit",
            Self::Busy => "busy",
            Self::CorruptRecord => "corrupt_record",
            Self::Backend => "backend",
        }
    }
}

/// A storage failure: its code, a message for logs, and for `invalid_record` the problems
/// (`/path problem`) and the top-level fields they name (`true`: a missing required field).
#[derive(Debug, Clone)]
pub(crate) struct StorageError {
    pub(crate) code: StorageErrorCode,
    pub(crate) message: String,
    pub(crate) details: Vec<String>,
    pub(crate) fields: Vec<(String, bool)>,
    /// For `conflict`: the record as stored now (`None`: it does not exist).
    pub(crate) current: Option<Box<FeatureRecord>>,
}

impl StorageError {
    pub(crate) fn new(code: StorageErrorCode, message: impl Into<String>) -> Self {
        Self {
            code,
            message: message.into(),
            details: Vec::new(),
            fields: Vec::new(),
            current: None,
        }
    }

    pub(crate) fn conflict(message: &str, current: Option<FeatureRecord>) -> Self {
        Self {
            current: current.map(Box::new),
            ..Self::new(StorageErrorCode::Conflict, message)
        }
    }

    pub(crate) fn backend(error: &crate::error::HostError) -> Self {
        Self::new(StorageErrorCode::Backend, error.to_string())
    }

    pub(crate) fn with_details(mut self, details: Vec<String>) -> Self {
        self.details = details;
        self
    }

    pub(crate) fn with_fields(mut self, fields: Vec<(String, bool)>) -> Self {
        self.fields = fields;
        self
    }
}

impl fmt::Display for StorageError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "{}: {}", self.code.as_str(), self.message)
    }
}
