//! Request bodies the tests send: guard envelopes, slot, navigation and page requests.

use serde_json::Value;

use super::{APP_ID, TRACE_ID};

/// A guard envelope for `tenant` with `input`, as bytes.
#[must_use]
pub fn envelope(tenant: &str, input: &Value) -> Vec<u8> {
    serde_json::to_vec(&serde_json::json!({
        "protocol": 1,
        "hook": "job.beforeComplete",
        "hookVersion": "1.0.0",
        "context": {
            "appId": APP_ID,
            "environment": "development",
            "tenantId": tenant,
            "actor": { "id": "user_123", "roles": ["technician"] },
            "traceId": TRACE_ID
        },
        "input": input
    }))
    .unwrap()
}

/// Hook input that the reference guard denies (commercial, over $5,000, no evidence).
#[must_use]
pub fn denied_input() -> Value {
    serde_json::json!({
        "job": { "id": "job_1", "kind": "commercial", "valueCents": 500_001, "status": "in_progress" },
        "evidence": { "verifiedPhotoRefs": [], "checklistComplete": false, "supervisorApproval": null }
    })
}

/// A slot request for `tenant`.
#[must_use]
pub fn slot_request(tenant: &str, slot_context: &Value) -> Vec<u8> {
    serde_json::to_vec(&serde_json::json!({
        "protocol": 1,
        "slot": "job.details.sidebar",
        "slotVersion": "1.0.0",
        "context": {
            "appId": APP_ID,
            "environment": "development",
            "tenantId": tenant,
            "actor": { "id": "user_123", "roles": ["technician"] },
            "traceId": TRACE_ID
        },
        "slotContext": slot_context
    }))
    .unwrap()
}

/// The trusted context of a signed request for `tenant`.
fn host_context(tenant: &str) -> Value {
    serde_json::json!({
        "appId": APP_ID,
        "environment": "development",
        "tenantId": tenant,
        "actor": { "id": "user_123", "roles": ["supervisor"] },
        "traceId": TRACE_ID
    })
}

/// A navigation request for `tenant` on the `custom.page` surface.
#[must_use]
pub fn navigation_request(tenant: &str) -> Vec<u8> {
    serde_json::to_vec(&serde_json::json!({
        "protocol": 1,
        "surface": "custom.page",
        "surfaceVersion": "1.0.0",
        "context": host_context(tenant)
    }))
    .unwrap()
}

/// A page request for `tenant` on the `custom.page` surface.
#[must_use]
pub fn page_request(tenant: &str, slug: &str, page_context: &Value) -> Vec<u8> {
    serde_json::to_vec(&serde_json::json!({
        "protocol": 1,
        "surface": "custom.page",
        "surfaceVersion": "1.0.0",
        "slug": slug,
        "context": host_context(tenant),
        "pageContext": page_context
    }))
    .unwrap()
}
