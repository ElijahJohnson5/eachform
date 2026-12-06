//! What [`crate::EachformServer::assert_allowed`] returns when an operation is blocked: a denial
//! (422) or no valid decision (503), each with RFC 9457 problem details for the host's API.

use std::fmt;

use serde_json::{Value, json};

use crate::decision::GuardDecision;

const DEFAULT_REASON_MESSAGE: &str = "Blocked by a rule installed for this account.";
const UNAVAILABLE_DETAIL: &str = "The rules for this operation could not be checked, so it was not carried out. Try again later.";

/// A guarded operation that must not be carried out.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct GuardBlocked {
    /// The hook.
    pub hook: String,
    /// The problem code (the hook's `error_codes`).
    pub code: String,
    /// The decision that blocked it (denied or unavailable).
    pub decision: Box<GuardDecision>,
}

impl GuardBlocked {
    /// `true` for a denial (422), `false` for no valid decision (503).
    #[must_use]
    pub fn is_denied(&self) -> bool {
        self.decision.outcome() == "denied"
    }

    /// 422 for a denial, 503 otherwise.
    #[must_use]
    pub fn status(&self) -> u16 {
        if self.is_denied() { 422 } else { 503 }
    }

    /// The denial reasons for end users: `{ feature, code, message }`.
    #[must_use]
    pub fn block_reasons(&self) -> Vec<Value> {
        self.decision
            .reasons()
            .iter()
            .map(|reason| {
                json!({
                    "feature": reason.feature,
                    "code": reason.reason_code.as_deref().unwrap_or("blocked"),
                    "message": reason.message.as_deref().unwrap_or(DEFAULT_REASON_MESSAGE),
                })
            })
            .collect()
    }

    /// What to tell the end user.
    #[must_use]
    pub fn detail(&self) -> String {
        if self.is_denied() {
            let messages: Vec<String> = self
                .decision
                .reasons()
                .iter()
                .map(|r| {
                    r.message
                        .clone()
                        .unwrap_or_else(|| DEFAULT_REASON_MESSAGE.to_owned())
                })
                .collect();
            messages.join("; ")
        } else {
            UNAVAILABLE_DETAIL.to_owned()
        }
    }

    /// RFC 9457 problem details (`application/problem+json`, send with `no-store`).
    #[must_use]
    pub fn problem_details(&self) -> Value {
        json!({
            "type": "about:blank",
            "title": if self.is_denied() { "Blocked by a rule" } else { "Rules unavailable" },
            "status": self.status(),
            "detail": self.detail(),
            "code": self.code,
            "reasons": self.block_reasons(),
            "traceId": self.decision.trace_id(),
        })
    }
}

impl fmt::Display for GuardBlocked {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        let trace = self.decision.trace_id();
        if self.is_denied() {
            write!(
                f,
                "guard {} denied the operation (trace {trace})",
                self.hook
            )
        } else {
            write!(
                f,
                "guard {} is unavailable; the operation is blocked (trace {trace})",
                self.hook
            )
        }
    }
}

impl std::error::Error for GuardBlocked {}
