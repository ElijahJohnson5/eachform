//! The JSON Schemas of the Console's contract: what its pages pass to slots, what its
//! resources take and return, and the input snapshots of its guard hooks. Every object is
//! closed (`additionalProperties: false`) and every list bounded, so the contract says exactly
//! what a feature can see.

use serde_json::{Value, json};

/// The most items a list resource returns.
pub const MAX_ITEMS: usize = 100;

const SLUG: &str = "^[a-z0-9][a-z0-9-]*$";

fn object(required: &[&str], properties: &Value) -> Value {
    json!({
        "type": "object",
        "additionalProperties": false,
        "required": required,
        "properties": properties,
    })
}

fn text(max: u32) -> Value {
    json!({ "type": "string", "minLength": 1, "maxLength": max })
}

fn slug() -> Value {
    json!({ "type": "string", "minLength": 1, "maxLength": 128, "pattern": SLUG })
}

fn optional_text() -> Value {
    json!({ "type": ["string", "null"], "maxLength": 255 })
}

/// `{}`: a slot, page or resource that needs nothing from the page.
pub fn nothing() -> Value {
    object(&[], &json!({}))
}

/// `{ app }`: one application of the organization, by slug.
pub fn app() -> Value {
    object(&["app"], &json!({ "app": slug() }))
}

/// `{ app? }`: a custom page's route context, an application of the organization when the URL
/// names one (`?app=`).
pub fn optional_app() -> Value {
    object(&[], &json!({ "app": slug() }))
}

/// `{ app, environment }`.
pub fn app_environment() -> Value {
    object(
        &["app", "environment"],
        &json!({ "app": slug(), "environment": slug() }),
    )
}

/// `{ app, feature }`: the feature page.
pub fn feature_page() -> Value {
    object(&["app", "feature"], &json!({ "app": slug(), "feature": slug() }))
}

/// `{ app, environment, review }`: one publication request.
pub fn review_page() -> Value {
    object(
        &["app", "environment", "review"],
        &json!({ "app": slug(), "environment": slug(), "review": text(64) }),
    )
}

/// `{ items: [item] }`, at most [`MAX_ITEMS`].
fn list(item: &Value) -> Value {
    object(
        &["items"],
        &json!({ "items": { "type": "array", "maxItems": MAX_ITEMS, "items": item } }),
    )
}

pub fn apps() -> Value {
    list(&object(
        &["slug", "name"],
        &json!({ "slug": slug(), "name": text(255) }),
    ))
}

pub fn environments() -> Value {
    list(&object(
        &["name", "isTest", "generation"],
        &json!({
            "name": slug(),
            "isTest": { "type": "boolean" },
            "generation": { "type": "integer", "minimum": 0 },
        }),
    ))
}

pub fn features() -> Value {
    list(&object(
        &["slug", "name", "madeByTenant"],
        &json!({ "slug": slug(), "name": text(255), "madeByTenant": { "type": "boolean" } }),
    ))
}

pub fn installations() -> Value {
    list(&object(
        &["tenant", "tenantName", "feature", "version", "state"],
        &json!({
            "tenant": text(128),
            "tenantName": optional_text(),
            "feature": slug(),
            "version": optional_text(),
            "state": { "enum": ["enabled", "disabled"] },
        }),
    ))
}

pub fn reviews() -> Value {
    list(&object(
        &[
            "id",
            "environment",
            "tenant",
            "feature",
            "version",
            "state",
            "requestedAt",
        ],
        &json!({
            "id": text(64),
            "environment": slug(),
            "tenant": text(255),
            "feature": optional_text(),
            "version": optional_text(),
            "state": text(64),
            "requestedAt": text(64),
        }),
    ))
}

pub fn activity() -> Value {
    list(&object(
        &["kind", "environment", "tenant", "feature", "version", "at"],
        &json!({
            "kind": text(64),
            "environment": slug(),
            "tenant": text(255),
            "feature": text(255),
            "version": optional_text(),
            "at": text(64),
        }),
    ))
}

pub fn members() -> Value {
    list(&object(
        &["name", "role"],
        &json!({
            "name": text(255),
            "role": { "enum": ["owner", "engineer", "publisher", "viewer"] },
        }),
    ))
}

/// `features.addNote`: a short internal note on a feature.
pub fn add_note_input() -> Value {
    object(
        &["app", "feature", "note"],
        &json!({ "app": slug(), "feature": slug(), "note": text(2000) }),
    )
}

pub fn add_note_output() -> Value {
    object(&["id"], &json!({ "id": text(64) }))
}

/// `publication.approve`: what a provider is about to approve.
pub fn approve_input() -> Value {
    object(
        &["app", "environment", "review", "tenant", "feature", "version"],
        &json!({
            "app": slug(),
            "environment": slug(),
            "review": text(64),
            "tenant": text(128),
            "feature": slug(),
            "version": text(64),
        }),
    )
}

/// `installation.install`: what a provider is about to install for a tenant.
pub fn install_input() -> Value {
    object(
        &["app", "environment", "tenant", "feature", "version", "grants"],
        &json!({
            "app": slug(),
            "environment": slug(),
            "tenant": text(128),
            "feature": slug(),
            "version": text(64),
            "grants": { "type": "array", "maxItems": 64, "uniqueItems": true, "items": text(128) },
        }),
    )
}
