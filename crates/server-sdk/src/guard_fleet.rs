//! The guard fleet (ADR-0021; the TS SDK's `guard-fleet.ts`): runtimes besides the main one, by
//! member name, that a host may evaluate a guard on and ask for attestations. A member's
//! allowed evaluation carries a **receipt** (its self-MACed attestation and the digest of the
//! envelope sent), and a member answers **readiness** requests: its instance and boot, the
//! generation it serves, the guard set it enforces and whether its kill switch denies a hook,
//! bound to the caller's challenge. Both are verified with the member's attestation key, derived
//! from its secret (`eachform_protocol::attestation`): a symmetric MAC, never a signature
//! (ADR-0010).

use std::collections::BTreeMap;
use std::sync::Arc;

use eachform_protocol::attestation::open;
use eachform_protocol::signing::body_sha256_hex;
use serde::Serialize;
use serde_json::{Value, json};

use crate::effects::{Clock, Ids};
use crate::error::ConfigError;
use crate::runtime::{
    CallOptions, ResolvedRuntime, RuntimeConfig, Transport, call_runtime, resolve_runtime,
};

/// The environment variable listing the fleet: `name=url,name=url`, every member under
/// `EACHFORM_RUNTIME_KEY_ID` and `EACHFORM_RUNTIME_SECRET`.
pub const GUARD_FLEET_ENV: &str = "EACHFORM_GUARD_FLEET";
const KEY_ID_ENV: &str = "EACHFORM_RUNTIME_KEY_ID";
const SECRET_ENV: &str = "EACHFORM_RUNTIME_SECRET";

const READINESS_TIMEOUT_MS: u64 = 2000;
const MAX_READINESS_BYTES: usize = 8192;

/// The evidence of a fleet member's allowed evaluation, for the host to keep with what it
/// commits (and verify later with [`crate::EachformServer::open_guard_attestation`]).
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GuardReceipt {
    /// The fleet member that evaluated.
    pub member: String,
    /// The runtime's evaluation attestation (`v1.<body>.<mac>`).
    pub token: String,
    /// SHA-256 (lower-case hex) of the envelope bytes that were sent.
    pub request_sha256: String,
}

/// A readiness request: for one tenant and hook, bound to a fresh challenge.
#[derive(Debug, Clone, Copy)]
pub struct ReadinessRequest<'a> {
    /// The tenant.
    pub tenant: &'a str,
    /// The hook.
    pub hook: &'a str,
    /// 32 to 128 lower-case hex characters, fresh per request.
    pub challenge: &'a str,
}

/// The answer of [`crate::EachformServer::attest_guard_readiness`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ReadinessResult {
    /// A verified readiness attestation for this request.
    Ready {
        /// The token, to keep as evidence.
        token: String,
        /// Its verified claims.
        claims: Value,
    },
    /// No verified attestation.
    NotReady {
        /// A short diagnostic for operators.
        detail: String,
        /// The runtime's own error code (`snapshot_expired`, …), when its answer was MACed.
        runtime_error: Option<String>,
    },
}

impl ReadinessResult {
    fn refused(detail: impl Into<String>) -> Self {
        Self::NotReady {
            detail: detail.into(),
            runtime_error: None,
        }
    }

    /// The TS SDK's JSON: `{ ok: true, token, claims }` or `{ ok: false, detail, runtimeError? }`.
    #[must_use]
    pub fn to_json(&self) -> Value {
        match self {
            Self::Ready { token, claims } => {
                json!({ "ok": true, "token": token, "claims": claims })
            }
            Self::NotReady {
                detail,
                runtime_error,
            } => {
                let mut value = json!({ "ok": false, "detail": detail });
                if let (Some(code), Value::Object(members)) = (runtime_error, &mut value) {
                    members.insert("runtimeError".to_owned(), json!(code));
                }
                value
            }
        }
    }
}

impl Serialize for ReadinessResult {
    fn serialize<S: serde::Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        self.to_json().serialize(serializer)
    }
}

fn is_member(name: &str) -> bool {
    (1..=32).contains(&name.len())
        && name
            .bytes()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
}

/// Resolves every member (names `^[a-z0-9-]{1,32}$`).
pub(crate) fn resolve_guard_fleet(
    config: Vec<(String, RuntimeConfig)>,
    transport: Option<&Arc<dyn Transport>>,
) -> Result<BTreeMap<String, Arc<ResolvedRuntime>>, ConfigError> {
    let mut fleet = BTreeMap::new();
    for (name, runtime) in config {
        if !is_member(&name) {
            return Err(ConfigError::new(
                "guard_fleet member names must match ^[a-z0-9-]{1,32}$",
            ));
        }
        let resolved = resolve_runtime(&runtime, transport.cloned())
            .map_err(|e| ConfigError::new(format!("guard_fleet.{name}: {e}")))?;
        if fleet.insert(name.clone(), Arc::new(resolved)).is_some() {
            return Err(ConfigError::new(format!(
                "guard_fleet member {name} is configured twice"
            )));
        }
    }
    Ok(fleet)
}

/// The fleet from `EACHFORM_GUARD_FLEET` (`name=url,…`) with `EACHFORM_RUNTIME_KEY_ID` and
/// `EACHFORM_RUNTIME_SECRET`; `None` when the list is unset or blank.
///
/// # Errors
///
/// A malformed list, or the key id or secret missing.
pub fn guard_fleet_from_env(
    env: impl Fn(&str) -> Option<String>,
) -> Result<Option<Vec<(String, RuntimeConfig)>>, ConfigError> {
    let Some(list) = env(GUARD_FLEET_ENV).filter(|list| !list.trim().is_empty()) else {
        return Ok(None);
    };
    let key_id = env(KEY_ID_ENV).filter(|v| !v.is_empty());
    let secret = env(SECRET_ENV).filter(|v| !v.is_empty());
    let (Some(key_id), Some(secret)) = (key_id, secret) else {
        return Err(ConfigError::new(format!(
            "{GUARD_FLEET_ENV} needs {KEY_ID_ENV} and {SECRET_ENV}"
        )));
    };
    let mut fleet: Vec<(String, RuntimeConfig)> = Vec::new();
    for entry in list.split(',') {
        let parsed = entry
            .split_once('=')
            .map(|(name, url)| (name.trim(), url.trim()))
            .filter(|(name, url)| !name.is_empty() && !url.is_empty());
        let Some((name, url)) = parsed.filter(|(name, _)| fleet.iter().all(|(n, _)| n != name))
        else {
            return Err(ConfigError::new(format!(
                "{GUARD_FLEET_ENV} must be a comma-separated list of distinct name=url pairs"
            )));
        };
        fleet.push((
            name.to_owned(),
            RuntimeConfig::new(url, key_id.clone(), secret.clone()),
        ));
    }
    Ok(Some(fleet))
}

/// The receipt of a member's allowed evaluation, when the runtime attested it.
pub(crate) fn receipt_of(
    member: &str,
    attestation: Option<String>,
    body: &[u8],
) -> Option<GuardReceipt> {
    attestation.map(|token| GuardReceipt {
        member: member.to_owned(),
        token,
        request_sha256: body_sha256_hex(body),
    })
}

/// The claims of a member's attestation, if it verifies under the member's key.
pub(crate) fn open_attestation(runtime: &ResolvedRuntime, token: &str) -> Option<Value> {
    open(&runtime.attestation_key, token)
}

/// Asks a member for a readiness attestation, verified (MAC, kind, challenge). Never errors.
pub(crate) async fn request_readiness(
    runtime: &ResolvedRuntime,
    clock: &dyn Clock,
    ids: &dyn Ids,
    request: ReadinessRequest<'_>,
    timeout_ms: Option<u64>,
) -> ReadinessResult {
    // `JSON.stringify` of { tenant, hook, challenge }: this order, not canonical.
    let text = |value: &str| serde_json::to_string(value).unwrap_or_default();
    let body = format!(
        "{{\"tenant\":{},\"hook\":{},\"challenge\":{}}}",
        text(request.tenant),
        text(request.hook),
        text(request.challenge)
    );
    let deadline = clock.deadline_ms() + timeout_ms.unwrap_or(READINESS_TIMEOUT_MS);
    let result = call_runtime(
        runtime,
        clock,
        ids,
        CallOptions {
            method: http::Method::POST,
            path: "/v1/guard-readiness",
            body: Some(body.into()),
            signed: true,
            deadline,
            max_response_bytes: MAX_READINESS_BYTES,
        },
    )
    .await;
    let bytes = match result {
        Ok(bytes) => bytes,
        Err(failure) => {
            return ReadinessResult::NotReady {
                detail: failure.detail,
                runtime_error: failure.runtime_error,
            };
        }
    };
    let Ok(answer) = serde_json::from_slice::<Value>(&bytes) else {
        return ReadinessResult::refused("readiness answer is not JSON");
    };
    let Some(token) = answer.get("attestation").and_then(Value::as_str) else {
        return ReadinessResult::refused("readiness answer has no token");
    };
    let Some(claims) = open_attestation(runtime, token) else {
        return ReadinessResult::refused("readiness attestation does not verify");
    };
    if claims["kind"] != "readiness" || claims["challenge"] != request.challenge {
        return ReadinessResult::refused("readiness attestation is for another request");
    }
    ReadinessResult::Ready {
        token: token.to_owned(),
        claims,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn fleets_from_env() {
        let env = |list: &'static str| {
            move |name: &str| match name {
                GUARD_FLEET_ENV => Some(list.to_owned()),
                KEY_ID_ENV => Some("k".to_owned()),
                SECRET_ENV => Some("00".to_owned()),
                _ => None,
            }
        };
        let fleet = guard_fleet_from_env(env("a=http://127.0.0.1:1, b=http://127.0.0.1:2"));
        let names: Vec<String> = fleet
            .ok()
            .flatten()
            .unwrap_or_default()
            .into_iter()
            .map(|(name, _)| name)
            .collect();
        assert_eq!(names, ["a", "b"]);
        assert!(guard_fleet_from_env(env("a=x,a=y")).is_err());
        assert!(guard_fleet_from_env(env("=x")).is_err());
        assert!(matches!(guard_fleet_from_env(env(" ")), Ok(None)));
        assert!(is_member("rt-1") && !is_member("A") && !is_member(""));
    }
}
