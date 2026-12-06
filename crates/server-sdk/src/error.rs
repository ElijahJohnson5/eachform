//! Errors: invalid configuration or registration (at startup, never per request), and what a
//! host callback returns when it fails.

use std::fmt;

/// An error a host callback (a resource's `authorize` or `resolve`, `ResolveContext`) returns.
/// The SDK never shows it to a browser: a failing resource drops its panel, a failing context
/// resolution is a `500` with a diagnostic id.
pub type HostError = Box<dyn std::error::Error + Send + Sync>;

/// Invalid server options or registration (the TS SDK's `EachformConfigError`). The message
/// names the setting or registration, never a secret.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ConfigError {
    message: String,
}

impl ConfigError {
    pub(crate) fn new(message: impl Into<String>) -> Self {
        Self {
            message: message.into(),
        }
    }

    /// What is wrong, e.g. `slot job.sidebar: resource jobs.get is not registered`.
    #[must_use]
    pub fn message(&self) -> &str {
        &self.message
    }
}

impl fmt::Display for ConfigError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.message)
    }
}

impl std::error::Error for ConfigError {}
