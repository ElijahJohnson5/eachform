//! Checks of the control plane's other answers, as the TS relay makes them: capabilities, a
//! draft, a refusal (409), a turn's status, and the publish policy's preview setting.

use serde_json::{Map, Value, json};

use super::conversation::{member, read_lines};
use super::patterns::{count, is_code, is_digest, is_slug, is_uuid, js_len, safe_integer, text};
use crate::context::TrustedContext;

type Object = Map<String, Value>;

const MAX_MESSAGE: usize = 2000;

/// The control plane's capabilities for this tenant and actor.
pub(crate) fn read_capabilities(value: &Object, context: &TrustedContext) -> Option<Object> {
    let contract = value.get("contractDigest")?;
    let valid = text(value, "appId").is_some_and(|app| js_len(app) <= 64 && is_slug(app))
        && text(value, "environmentId").is_some_and(is_uuid)
        && text(value, "tenantId") == Some(context.tenant_id.as_str())
        && text(value, "actorId") == Some(context.actor.id.as_str())
        && (contract.is_null() || contract.as_str().is_some_and(is_digest));
    let mut out = Object::new();
    for name in [
        "appId",
        "environmentId",
        "tenantId",
        "actorId",
        "contractDigest",
    ] {
        out.insert(name.to_owned(), member(value, name));
    }
    valid.then_some(out)
}

/// The control plane's `preview.data` (the environment's publish policy), if it says.
pub(crate) fn read_preview_data(value: &Object) -> Option<&str> {
    match value.get("preview")? {
        Value::Object(preview) => text(preview, "data"),
        _ => None,
    }
}

/// A Studio draft (`POST drafts`, `GET drafts/{id}`).
pub(crate) fn read_draft(value: &Object) -> Option<Object> {
    let valid = text(value, "featureId").is_some_and(is_uuid)
        && text(value, "draftId").is_some_and(is_uuid)
        && text(value, "slug").is_some_and(|slug| js_len(slug) <= 80 && is_slug(slug))
        && value
            .get("revision")
            .and_then(count)
            .is_some_and(|revision| revision >= 1)
        && text(value, "sourceDigest").is_some_and(is_digest);
    let mut out = Object::new();
    for name in ["featureId", "draftId", "slug", "revision", "sourceDigest"] {
        out.insert(name.to_owned(), member(value, name));
    }
    valid.then_some(out)
}

/// A control-plane refusal (409) reduced to what Studio shows.
pub(crate) fn read_refusal(value: Option<&Object>) -> Option<Object> {
    let value = value?;
    let code = text(value, "code").filter(|code| is_code(code))?;
    let message = text(value, "message").filter(|m| !m.is_empty() && js_len(m) <= MAX_MESSAGE)?;
    let mut out = Object::new();
    out.insert("code".to_owned(), json!(code));
    out.insert("message".to_owned(), json!(message));
    if let Some(details @ Value::Object(_)) = value.get("details") {
        out.insert("details".to_owned(), details.clone());
    }
    Some(out)
}

/// A turn as the control plane reports it (`GET …/turns/{turnId}`).
#[derive(Debug)]
pub(crate) struct TurnStatus {
    pub(crate) kind: Value,
    pub(crate) status: String,
    pub(crate) failure: Value,
    pub(crate) version: Value,
    pub(crate) changes: Vec<Value>,
    pub(crate) inverse: Option<Vec<Value>>,
}

/// The control plane's view of turn `turn_id`, checked.
pub(crate) fn read_turn_status(value: &Object, turn_id: &str) -> Option<TurnStatus> {
    let changes = read_lines(value.get("changes"))?;
    let inverse = match value.get("inverse") {
        None | Some(Value::Null) => None,
        Some(Value::Array(batches)) if batches.iter().all(Value::is_object) => {
            Some(batches.clone())
        }
        Some(_) => return None,
    };
    let failure = value.get("failure")?;
    let version = value.get("version")?;
    let status = text(value, "status").filter(|s| matches!(*s, "running" | "saved" | "failed"))?;
    let valid = text(value, "turnId") == Some(turn_id)
        && matches!(text(value, "kind"), Some("model" | "edit"))
        && (failure.is_null() || failure.as_str().is_some_and(|f| js_len(f) <= 64))
        && (version.is_null() || safe_integer(version));
    valid.then(|| TurnStatus {
        kind: member(value, "kind"),
        status: status.to_owned(),
        failure: failure.clone(),
        version: version.clone(),
        changes,
        inverse,
    })
}
