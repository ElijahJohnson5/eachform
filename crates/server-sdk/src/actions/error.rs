//! Why a host action call did not succeed (the TS SDK's `ActionError`): a stable code, its HTTP
//! status and RFC 9457 problem details. The browser routes answer with these; host code that
//! calls [`crate::EachformServer::invoke`] gets them as errors.

use std::fmt;

use serde_json::{Value, json};

/// The stable code of an [`ActionError`].
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum ActionErrorCode {
    /// No action of that name is registered (404).
    UnknownAction,
    /// The input is not JSON or fails the input schema, or the idempotency key is malformed
    /// (422).
    InvalidActionInput,
    /// The host's `authorize` did not allow the call (403).
    ActionDenied,
    /// The key was already used with other input or by another actor (409).
    IdempotencyConflict,
    /// A call with the same key is still running (409).
    ActionInProgress,
    /// A call with the same key may have taken effect, but its result is unknown (409).
    ActionOutcomeUnknown,
    /// The tenant holds its quota of stored results (429).
    ActionQuotaExceeded,
    /// `authorize` or `run` failed, or the output failed its schema (500).
    ActionFailed,
    /// `run` missed its deadline; its effect is unknown (504).
    ActionTimeout,
    /// Storage or the audit sink is missing or failing (503).
    ActionUnavailable,
}

impl ActionErrorCode {
    /// The wire code, e.g. `action_denied`.
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::UnknownAction => "unknown_action",
            Self::InvalidActionInput => "invalid_action_input",
            Self::ActionDenied => "action_denied",
            Self::IdempotencyConflict => "idempotency_conflict",
            Self::ActionInProgress => "action_in_progress",
            Self::ActionOutcomeUnknown => "action_outcome_unknown",
            Self::ActionQuotaExceeded => "action_quota_exceeded",
            Self::ActionFailed => "action_failed",
            Self::ActionTimeout => "action_timeout",
            Self::ActionUnavailable => "action_unavailable",
        }
    }

    /// The HTTP status.
    #[must_use]
    pub const fn status(self) -> u16 {
        match self {
            Self::UnknownAction => 404,
            Self::InvalidActionInput => 422,
            Self::ActionDenied => 403,
            Self::IdempotencyConflict | Self::ActionInProgress | Self::ActionOutcomeUnknown => 409,
            Self::ActionQuotaExceeded => 429,
            Self::ActionFailed => 500,
            Self::ActionTimeout => 504,
            Self::ActionUnavailable => 503,
        }
    }

    /// The problem title.
    #[must_use]
    pub const fn title(self) -> &'static str {
        match self {
            Self::UnknownAction => "Unknown action",
            Self::InvalidActionInput => "Invalid action input",
            Self::ActionDenied => "Action not allowed",
            Self::IdempotencyConflict => "Request key reused",
            Self::ActionInProgress => "Action in progress",
            Self::ActionOutcomeUnknown => "Outcome unknown",
            Self::ActionQuotaExceeded => "Too many actions",
            Self::ActionFailed => "Action failed",
            Self::ActionTimeout => "Action timed out",
            Self::ActionUnavailable => "Action unavailable",
        }
    }

    /// The problem detail, safe to show to end users.
    #[must_use]
    pub const fn detail(self) -> &'static str {
        match self {
            Self::UnknownAction => "This action does not exist.",
            Self::InvalidActionInput => "The action input is not valid.",
            Self::ActionDenied => "You are not allowed to do this.",
            Self::IdempotencyConflict => {
                "This request key was already used for a different request."
            }
            Self::ActionInProgress => {
                "The same request is still being processed. Try again shortly."
            }
            Self::ActionOutcomeUnknown => {
                "This request may already have taken effect, but its result is unknown. Check \
                 before trying again."
            }
            Self::ActionQuotaExceeded => {
                "Too many actions were recorded recently. Try again later."
            }
            Self::ActionFailed => "The action could not be completed.",
            Self::ActionTimeout => {
                "The action did not finish in time. It may still complete; check before retrying."
            }
            Self::ActionUnavailable => "The action cannot run right now. Try again later.",
        }
    }

    /// Whether the call may have taken effect (a sequence never repeats such a step).
    #[must_use]
    pub const fn outcome_unknown(self) -> bool {
        matches!(
            self,
            Self::ActionTimeout | Self::ActionOutcomeUnknown | Self::ActionInProgress
        )
    }
}

/// A host action call that did not succeed. Every one was audited (except an unknown action).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ActionError {
    /// The action name.
    pub action: String,
    /// Why.
    pub code: ActionErrorCode,
    /// The call's trace id.
    pub trace_id: String,
    /// Present for server-side failures (`action_failed`, `action_timeout`,
    /// `action_unavailable`, `action_quota_exceeded`): the id of the logged details.
    pub diagnostic_id: Option<String>,
}

impl ActionError {
    /// The HTTP status of [`ActionError::code`].
    #[must_use]
    pub const fn status(&self) -> u16 {
        self.code.status()
    }

    /// RFC 9457 problem details: `type`, `title`, `status`, `detail`, `code`, `traceId` and
    /// `diagnosticId` when there is one.
    #[must_use]
    pub fn to_problem_details(&self) -> Value {
        let mut details = json!({
            "type": "about:blank",
            "title": self.code.title(),
            "status": self.code.status(),
            "detail": self.code.detail(),
            "code": self.code.as_str(),
            "traceId": self.trace_id,
        });
        if let (Some(id), Value::Object(members)) = (&self.diagnostic_id, &mut details) {
            members.insert("diagnosticId".to_owned(), Value::String(id.clone()));
        }
        details
    }
}

impl fmt::Display for ActionError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "action {}: {}", self.action, self.code.as_str())
    }
}

impl std::error::Error for ActionError {}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn problem_details_carry_the_diagnostic_id_of_server_failures() {
        let error = ActionError {
            action: "jobs.addNote".to_owned(),
            code: ActionErrorCode::ActionTimeout,
            trace_id: "t".to_owned(),
            diagnostic_id: Some("d".to_owned()),
        };
        let details = error.to_problem_details();
        assert_eq!(details["status"], 504);
        assert_eq!(details["code"], "action_timeout");
        assert_eq!(details["diagnosticId"], "d");
        assert_eq!(error.to_string(), "action jobs.addNote: action_timeout");
    }
}
