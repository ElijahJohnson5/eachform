//! What the fake runtime (`fake_runtime.rs`) answers for the Console's guard hooks and its
//! installation index, scripted per test (nextest runs each test in its own process):
//!
//! - `/v1/evaluate-guard`: [`Guard::Allow`] by default, a denial with a reason, a signed `503`
//!   (a runtime that is down) or no answer within the hook's deadline. Every evaluation is
//!   attested (`x-eachform-guard-attestation`, sealed with the attestation key of the fake's
//!   secret), as a guard fleet member attests, so the fake serves as one too.
//! - `/v1/installation-index`: the signed index [`index`] was given (the control plane's own,
//!   from its runtime sync), else a signed `404`.

use std::sync::Mutex;
use std::time::Duration;

use eachform_protocol::attestation::{AttestationKey, seal};
use serde_json::{Value, json};

use super::fake_runtime::SECRET;

/// How the next evaluations answer.
#[derive(Debug, Clone, Copy)]
pub enum Guard {
    Allow,
    /// Allowed, without an attestation (not what a fleet member must send).
    AllowUnattested,
    /// Denied by `console-release-checklist`, with this message for the operator.
    Deny(&'static str),
    /// A signed 503: the runtime is down.
    Down,
    /// No answer before the hook's 100 ms deadline.
    Hang,
}

static GUARD: Mutex<Guard> = Mutex::new(Guard::Allow);
static INDEX: Mutex<Option<Value>> = Mutex::new(None);
static EVALUATED: Mutex<Vec<Value>> = Mutex::new(Vec::new());

pub fn script(guard: Guard) {
    *GUARD.lock().unwrap() = guard;
}

/// Serves this signed index envelope at `/v1/installation-index`.
pub fn index(envelope: Value) {
    *INDEX.lock().unwrap() = Some(envelope);
}

/// Every guard envelope the fake evaluated, in order.
pub fn evaluated() -> Vec<Value> {
    EVALUATED.lock().unwrap().clone()
}

/// One answer: status, body and the attestation to send with it.
pub struct Reply {
    pub status: u16,
    pub body: Value,
    pub attestation: Option<String>,
}

/// The answer for `path`, if it is one of the paths scripted here.
pub async fn answer(path: &str, body: &[u8]) -> Option<Reply> {
    match path {
        "/v1/installation-index" => Some(match INDEX.lock().unwrap().clone() {
            Some(envelope) => reply(200, envelope),
            None => reply(404, json!({ "error": "not_found" })),
        }),
        "/v1/evaluate-guard" => Some(evaluate(serde_json::from_slice(body).unwrap()).await),
        _ => None,
    }
}

fn reply(status: u16, body: Value) -> Reply {
    Reply {
        status,
        body,
        attestation: None,
    }
}

async fn evaluate(envelope: Value) -> Reply {
    EVALUATED.lock().unwrap().push(envelope.clone());
    let trace = envelope["context"]["traceId"].clone();
    let guard = *GUARD.lock().unwrap();
    let body = match guard {
        Guard::Allow | Guard::AllowUnattested => {
            json!({ "outcome": "allowed", "reasons": [], "generation": 3, "traceId": trace })
        }
        Guard::Deny(message) => json!({
            "outcome": "denied",
            "reasons": [{
                "feature": "console-release-checklist",
                "reasonCode": "checklist.incomplete",
                "message": message,
            }],
            "generation": 3,
            "traceId": trace,
        }),
        Guard::Down => return reply(503, json!({ "error": "unavailable" })),
        Guard::Hang => {
            tokio::time::sleep(Duration::from_secs(2)).await;
            return reply(503, json!({ "error": "unavailable" }));
        }
    };
    if matches!(guard, Guard::AllowUnattested) {
        return reply(200, body);
    }
    let key = AttestationKey::derive(&SECRET).unwrap();
    let claims =
        json!({ "kind": "evaluation", "hook": envelope["hook"], "traceId": trace, "outcome": body["outcome"] });
    Reply {
        status: 200,
        body,
        attestation: Some(seal(&key, &claims).unwrap()),
    }
}
