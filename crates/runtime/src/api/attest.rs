//! Runtime attestations (ADR-0021, `eachform_protocol::attestation`): who this instance is, and
//! what it enforces for one tenant and hook.
//!
//! - **Identity.** The instance id (managed mode: the id persisted in the cache directory, set by
//!   the syncer; `local` otherwise) and a boot id drawn at process start. A restarted instance
//!   has a new boot id, so a host that recorded its readiness sees the restart and asks it to
//!   attest again before its answers count.
//! - **Readiness** (`POST /v1/guard-readiness`, signed): the served generation, the lease end,
//!   the guard set enforced for the tenant and hook (after the kill switch's disables), whether
//!   the kill switch denies that hook for the tenant, and the host's challenge. Only an active
//!   generation within its lease attests; otherwise `503` `snapshot_expired` / `state_unknown`.
//! - **Evaluation** (header `x-eachform-guard-attestation` on `POST /v1/evaluate-guard`): the
//!   request body digest, trace id, generation, guard set and outcome of this evaluation.
//!
//! Both are sealed under the attestation key of the request's key id. The response MAC still
//! authenticates the answer as a whole; the token is what the host keeps.

use std::sync::OnceLock;
use std::time::{SystemTime, UNIX_EPOCH};

use eachform_protocol::attestation::{GuardSetMember, guard_set_digest};
use eachform_protocol::signing::body_sha256_hex;
use hyper::StatusCode;
use serde::Deserialize;
use serde_json::{Value, json};
use tracing::warn;

use super::handlers::{ResponseBody, error_response, json_response};
use super::{Active, Runtime, Serving};
use crate::installations::Installations;
use crate::killswitch::KillSwitch;

/// Largest challenge, in hex characters.
const MAX_CHALLENGE_HEX: usize = 128;

/// This process's identity in attestations.
#[derive(Debug)]
pub(crate) struct Identity {
    instance: OnceLock<String>,
    boot: String,
}

impl Identity {
    pub(crate) fn new() -> Self {
        Self {
            instance: OnceLock::new(),
            boot: crate::managed::random_hex(16),
        }
    }

    fn instance(&self) -> &str {
        self.instance.get().map_or("local", String::as_str)
    }
}

/// `POST /v1/guard-readiness` body.
#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
struct ReadinessRequest {
    tenant: String,
    hook: String,
    challenge: String,
}

/// Who and what an attestation is about.
#[derive(Clone, Copy)]
struct Subject<'a> {
    kind: &'a str,
    key_id: &'a str,
    tenant: &'a str,
    hook: &'a str,
}

/// What a guard evaluation attests besides the identity and the active generation.
pub(super) struct Evaluated<'a> {
    pub(super) key_id: &'a str,
    pub(super) tenant: &'a str,
    pub(super) hook: &'a str,
    pub(super) trace_id: &'a str,
    pub(super) request_body: &'a [u8],
    pub(super) guard_set: &'a [GuardSetMember],
    pub(super) outcome: &'a str,
}

impl Runtime {
    /// Sets the instance id attestations name (once; managed mode, from the cache directory).
    pub fn set_instance_id(&self, id: &str) {
        let _ = self.inner.identity.instance.set(id.to_owned());
    }

    /// The boot id of this process (attestations name it; a restart changes it).
    #[must_use]
    pub fn boot_id(&self) -> &str {
        &self.inner.identity.boot
    }

    fn attestation_base(
        &self,
        subject: &Subject<'_>,
        active: &Active,
        guard_set: &[GuardSetMember],
    ) -> Option<serde_json::Map<String, Value>> {
        let Subject {
            kind,
            key_id,
            tenant,
            hook,
        } = *subject;
        let installations = active.installations();
        let digest = guard_set_digest(guard_set).ok()?;
        let lease = active.lease().map_or(0, |lease| lease.not_after);
        let Value::Object(map) = json!({
            "attestation": 1,
            "kind": kind,
            "keyId": key_id,
            "instance": self.inner.identity.instance(),
            "boot": self.inner.identity.boot,
            "app": installations.app_id(),
            "environment": installations.environment(),
            "tenant": tenant,
            "hook": hook,
            "generation": installations.generation(),
            "guardSet": digest,
            "leaseNotAfter": lease,
            "issuedAt": now_ms(),
        }) else {
            return None;
        };
        Some(map)
    }

    /// The evaluation attestation for one answered `evaluate-guard` request, or `None` if it
    /// cannot be sealed (the host then has no receipt and fails closed for a mandatory hook).
    pub(super) fn evaluation_attestation(
        &self,
        active: &Active,
        evaluated: &Evaluated<'_>,
    ) -> Option<String> {
        let subject = Subject {
            kind: "evaluation",
            key_id: evaluated.key_id,
            tenant: evaluated.tenant,
            hook: evaluated.hook,
        };
        let mut map = self.attestation_base(&subject, active, evaluated.guard_set)?;
        map.insert(
            "request".into(),
            body_sha256_hex(evaluated.request_body).into(),
        );
        map.insert("traceId".into(), evaluated.trace_id.into());
        map.insert("outcome".into(), evaluated.outcome.into());
        self.inner
            .keys
            .seal_attestation(evaluated.key_id, &Value::Object(map))
    }

    /// `POST /v1/guard-readiness`: the readiness attestation for a tenant and hook.
    pub(super) fn guard_readiness(
        &self,
        key_id: &str,
        serving: &Serving,
        body: &[u8],
    ) -> hyper::Response<ResponseBody> {
        let request: ReadinessRequest = match serde_json::from_slice(body) {
            Ok(request) => request,
            Err(_) => return error_response(StatusCode::BAD_REQUEST, "invalid_request"),
        };
        let challenge_ok = (32..=MAX_CHALLENGE_HEX).contains(&request.challenge.len())
            && request.challenge.len().is_multiple_of(2)
            && request
                .challenge
                .bytes()
                .all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'));
        if !challenge_ok || request.tenant.is_empty() || request.tenant.len() > 128 {
            return error_response(StatusCode::BAD_REQUEST, "invalid_request");
        }
        let active = match serving {
            Serving::Active(active) => active,
            Serving::Expired(_) => {
                warn!(tenant = %request.tenant, "readiness refused: the lease ended");
                return error_response(StatusCode::SERVICE_UNAVAILABLE, "snapshot_expired");
            }
            Serving::Unknown => {
                return error_response(StatusCode::SERVICE_UNAVAILABLE, "state_unknown");
            }
        };
        let installations = active.installations();
        let Some(hook) = installations.hook(&request.hook) else {
            return error_response(StatusCode::BAD_REQUEST, "unknown_hook");
        };
        let kill_switch = self.kill_switch();
        let (_, guard_set) = enforced(
            &kill_switch,
            installations,
            &request.tenant,
            &request.hook,
            &hook.version,
        );
        let installs = installations.installations(&request.tenant);
        let deny = kill_switch.denies_everything()
            || !kill_switch
                .deny_reasons(&request.tenant, &request.hook, installs)
                .is_empty();
        let subject = Subject {
            kind: "readiness",
            key_id,
            tenant: &request.tenant,
            hook: &request.hook,
        };
        let Some(mut map) = self.attestation_base(&subject, active, &guard_set) else {
            return error_response(StatusCode::INTERNAL_SERVER_ERROR, "internal");
        };
        let mut sorted = guard_set;
        sorted.sort();
        map.insert("guards".into(), json!(sorted));
        map.insert("killSwitchDeny".into(), deny.into());
        map.insert("challenge".into(), request.challenge.into());
        map.insert("state".into(), "active".into());
        match self
            .inner
            .keys
            .seal_attestation(key_id, &Value::Object(map))
        {
            Some(token) => json_response(StatusCode::OK, &json!({ "attestation": token })),
            None => error_response(StatusCode::INTERNAL_SERVER_ERROR, "internal"),
        }
    }
}

/// The guards enforced for a tenant and hook under `kill_switch` (its effective disables
/// removed), with their guard set. Evaluation and readiness use this one definition.
pub(super) fn enforced(
    kill_switch: &KillSwitch,
    installations: &Installations,
    tenant: &str,
    hook: &str,
    hook_version: &str,
) -> (Vec<crate::sandbox::GuardModule>, Vec<GuardSetMember>) {
    installations.enforced_guards(tenant, hook, hook_version, |install| {
        kill_switch.disables(tenant, install)
    })
}

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |since| {
            u64::try_from(since.as_millis()).unwrap_or(u64::MAX)
        })
}
