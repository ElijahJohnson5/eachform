//! The runtime health probe: an unsigned `GET /v1/health` (it carries no tenant data), parsed
//! as `runtime-health`. A runtime that answers but has no usable snapshot is reachable and
//! unhealthy: every guarded operation fails closed until it syncs.

use eachform_protocol::{Document, parse_document};
use serde_json::{Value, json};

use crate::runtime::{CallOptions, call_runtime};
use crate::server::Inner;

const DEFAULT_HEALTH_TIMEOUT_MS: u64 = 1000;

/// The result of [`crate::EachformServer::runtime_health`].
#[derive(Debug, Clone, PartialEq)]
pub struct RuntimeHealth {
    /// Whether the runtime answered with a valid health document.
    pub reachable: bool,
    /// Reachable, `ok`, installation state known and not expired.
    pub healthy: bool,
    /// The report as the TS SDK's JSON (`health`, `mode`, `state`, `generation`, `notAfter`,
    /// `latencyMs`, or `reason` and `detail`; `installationIndex` when configured).
    pub report: Value,
}

pub(crate) async fn runtime_health<H>(inner: &Inner<H>, timeout_ms: Option<u64>) -> RuntimeHealth {
    let started = inner.clock.deadline_ms();
    let with_index = |mut report: Value| {
        if let Some(index) = &inner.index {
            report["installationIndex"] =
                serde_json::to_value(index.status()).unwrap_or(Value::Null);
        }
        report
    };
    let unreachable = |reason: &str, detail: String, latency: u64| RuntimeHealth {
        reachable: false,
        healthy: false,
        report: with_index(json!({
            "reachable": false,
            "healthy": false,
            "reason": reason,
            "detail": detail,
            "latencyMs": latency,
        })),
    };
    let Some(runtime) = &inner.runtime else {
        return RuntimeHealth {
            reachable: false,
            healthy: false,
            report: json!({
                "reachable": false,
                "healthy": false,
                "reason": "not_configured",
                "detail": "no runtime",
                "latencyMs": 0,
            }),
        };
    };
    let result = call_runtime(
        runtime,
        inner.clock.as_ref(),
        inner.ids.as_ref(),
        CallOptions {
            method: http::Method::GET,
            path: "/v1/health",
            body: None,
            signed: false,
            deadline: started + timeout_ms.unwrap_or(DEFAULT_HEALTH_TIMEOUT_MS),
            max_response_bytes: Document::RuntimeHealth.limits().max_bytes,
        },
    )
    .await;
    let latency = inner.clock.deadline_ms().saturating_sub(started);
    let body = match result {
        Ok(body) => body,
        Err(failure) => return unreachable(failure.kind.as_str(), failure.detail, latency),
    };
    let health = match parse_document(Document::RuntimeHealth, &body) {
        Ok(health) => health,
        Err(error) => return unreachable("invalid_response", error.to_string(), latency),
    };
    let known = health["installationState"] == "known";
    let state = if known {
        health["state"].as_str().unwrap_or("active").to_owned()
    } else {
        "unknown".to_owned()
    };
    let generation = if known {
        health["generation"].as_u64()
    } else {
        None
    };
    let not_after = if known {
        health["notAfter"].as_str().map(str::to_owned)
    } else {
        None
    };
    if let (Some(index), Some(generation)) = (&inner.index, generation) {
        index.observe(generation);
    }
    if state != "active" {
        tracing::warn!(state = %state, generation, "eachform.runtime.state");
    }
    let healthy = health["status"] == "ok" && known && state != "expired";
    let mut report = json!({
        "reachable": true,
        "healthy": healthy,
        "health": health,
        "state": state,
        "generation": generation,
        "notAfter": not_after,
        "latencyMs": latency,
    });
    if let Some(mode) = health.get("mode") {
        report["mode"] = mode.clone();
    }
    RuntimeHealth {
        reachable: true,
        healthy,
        report: with_index(report),
    }
}
