//! The exact request bodies the relay accepts, as the TS relay reads them: an authoring start, a
//! turn or a build (`readAuthoringBody`), a direct edit (`readEditBody`), a publishing operation
//! (`readPublishingBody`) and a live preview (`readPreviewBody`). Anything else is `None` (400).

use bytes::Bytes;
use http::HeaderMap;
use serde_json::{Map, Value};

use super::patterns::{
    count, is_blank, is_digest, is_page_slug, is_place, is_region, is_slug, is_uuid, js_len, keys,
    text,
};
use crate::browser::header_text;

type Object = Map<String, Value>;

const MAX_AUTHORING_BYTES: usize = 8 * 1024;
const MAX_EDIT_BYTES: usize = 32 * 1024;
const MAX_PUBLISHING_BYTES: usize = 1024;
const MAX_PREVIEW_BYTES: usize = 8 * 1024;
/// Longest administrator message.
pub(crate) const MAX_AUTHOR_MESSAGE: usize = 2000;
const MAX_NAME: usize = 200;
const MAX_CONTEXT_MEMBERS: usize = 16;

/// `content-length` declares more than `max` (a malformed value declares nothing).
fn declares_more_than(headers: &HeaderMap, max: usize) -> bool {
    header_text(headers, "content-length")
        .and_then(|value| value.trim().parse::<f64>().ok())
        .is_some_and(|declared| declared.is_finite() && declared > max as f64)
}

/// `^application\/json(?:\s*;\s*charset=utf-8)?$` (case-insensitive).
fn is_json_type(headers: &HeaderMap) -> bool {
    let value = header_text(headers, "content-type")
        .unwrap_or_default()
        .to_ascii_lowercase();
    let Some(rest) = value.strip_prefix("application/json") else {
        return false;
    };
    if rest.is_empty() {
        return true;
    }
    rest.trim_start()
        .strip_prefix(';')
        .is_some_and(|parameter| parameter.trim_start() == "charset=utf-8")
}

/// The body as a JSON object within `max` bytes, after the header checks.
fn json_object(headers: &HeaderMap, body: &Bytes, max: usize, typed: bool) -> Option<Object> {
    if typed && (declares_more_than(headers, max) || !is_json_type(headers)) {
        return None;
    }
    if body.len() > max {
        return None;
    }
    let text = std::str::from_utf8(body).ok()?;
    match serde_json::from_str::<Value>(text).ok()? {
        Value::Object(object) => Some(object),
        _ => None,
    }
}

/// An empty body (`content-length` declaring nothing more).
pub(crate) fn is_empty_body(headers: &HeaderMap, body: &Bytes) -> bool {
    !declares_more_than(headers, 0) && body.is_empty()
}

/// What an authoring start, turn or build request says.
#[derive(Debug, Clone)]
pub(crate) enum AuthoringBody {
    Feature(String),
    Blank(Option<String>),
    Turn {
        message: String,
        expected_version: u64,
        turn_id: Option<String>,
        place: Option<String>,
    },
    Candidate(u64),
}

/// The authoring kinds whose body this reads.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum AuthoringKind {
    Start,
    Candidate,
    Turn,
}

pub(crate) fn read_authoring_body(
    headers: &HeaderMap,
    body: &Bytes,
    kind: AuthoringKind,
) -> Option<AuthoringBody> {
    let value = json_object(headers, body, MAX_AUTHORING_BYTES, true)?;
    let shape = keys(&value);
    if kind == AuthoringKind::Start && text(&value, "start") == Some("blank") {
        if shape == "start" {
            return Some(AuthoringBody::Blank(None));
        }
        let name = text(&value, "name").filter(|n| !n.is_empty() && js_len(n) <= MAX_NAME)?;
        return (shape == "name,start").then(|| AuthoringBody::Blank(Some(name.to_owned())));
    }
    if kind == AuthoringKind::Start {
        let feature = text(&value, "feature").filter(|f| js_len(f) <= 80 && is_slug(f))?;
        return (shape == "feature").then(|| AuthoringBody::Feature(feature.to_owned()));
    }
    if kind == AuthoringKind::Candidate {
        let version = value
            .get("draftVersion")
            .and_then(count)
            .filter(|v| *v >= 1)?;
        return (shape == "draftVersion").then_some(AuthoringBody::Candidate(version));
    }
    let place = match value.get("place") {
        None => None,
        Some(Value::Object(placed)) => {
            let names: Vec<&String> = placed.keys().collect();
            let slot = text(placed, "slot").filter(|s| js_len(s) <= 64 && is_place(s));
            Some(slot.filter(|_| names.len() == 1)?.to_owned())
        }
        Some(_) => return None,
    };
    let rest: Vec<&str> = shape.split(',').filter(|key| *key != "place").collect();
    let rest = rest.join(",");
    let identified = rest == "expectedVersion,message,turnId";
    let turn_id = if identified {
        Some(text(&value, "turnId").filter(|id| is_uuid(id))?.to_owned())
    } else {
        None
    };
    let message = text(&value, "message")
        .filter(|m| !is_blank(m) && js_len(m) <= MAX_AUTHOR_MESSAGE)?
        .to_owned();
    let expected_version = value.get("expectedVersion").and_then(count)?;
    (rest == "expectedVersion,message" || identified).then_some(AuthoringBody::Turn {
        message,
        expected_version,
        turn_id,
        place,
    })
}

/// A direct edit: operations, or the undo of an earlier turn.
#[derive(Debug, Clone)]
pub(crate) struct EditBody {
    pub(crate) turn_id: String,
    pub(crate) expected_version: u64,
    /// The operations (`Ok`), or the turn to undo (`Err`).
    pub(crate) edit: Result<Value, String>,
}

pub(crate) fn read_edit_body(headers: &HeaderMap, body: &Bytes) -> Option<EditBody> {
    let value = json_object(headers, body, MAX_EDIT_BYTES, true)?;
    let turn_id = text(&value, "turnId").filter(|id| is_uuid(id))?.to_owned();
    let expected_version = value.get("expectedVersion").and_then(count)?;
    let shape = keys(&value);
    let edit = match (shape.as_str(), value.get("ops"), value.get("undo")) {
        ("expectedVersion,ops,turnId", Some(ops @ Value::Object(_)), _) => Ok(ops.clone()),
        ("expectedVersion,turnId,undo", _, Some(Value::Object(undo))) => {
            let undone = text(undo, "turnId").filter(|id| is_uuid(id) && *id != turn_id)?;
            if undo.len() != 1 {
                return None;
            }
            Err(undone.to_owned())
        }
        _ => return None,
    };
    Some(EditBody {
        turn_id,
        expected_version,
        edit,
    })
}

/// A member of a publishing body and its check.
type Field = (&'static str, fn(&str) -> bool);

/// The body kinds of publishing operations.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum PublishingBody {
    Publication,
    Rollback,
    Name,
    Switch,
}

pub(crate) fn read_publishing_body(
    headers: &HeaderMap,
    body: &Bytes,
    kind: PublishingBody,
) -> Option<Value> {
    let value = json_object(headers, body, MAX_PUBLISHING_BYTES, true)?;
    let fields: &[Field] = match kind {
        PublishingBody::Publication => &[("bindingDigest", is_digest)],
        PublishingBody::Rollback => &[
            ("targetArtifactDigest", is_digest),
            ("expectedArtifactDigest", is_digest),
        ],
        PublishingBody::Name => &[("name", |n| !n.is_empty() && js_len(n) <= MAX_NAME)],
        PublishingBody::Switch => &[("expectedArtifactDigest", is_digest)],
    };
    let valid = value.len() == fields.len()
        && fields
            .iter()
            .all(|(name, test)| text(&value, name).is_some_and(test));
    valid.then_some(Value::Object(value))
}

/// What a live preview asks for.
#[derive(Debug, Clone)]
pub(crate) struct PreviewBody {
    /// `None`: the saved draft; `Some(turn)`: what that running turn is changing.
    pub(crate) working: Option<String>,
    pub(crate) slug: Option<String>,
    pub(crate) region: Option<String>,
    pub(crate) page_context: Object,
}

fn scalar(value: &Value) -> bool {
    match value {
        Value::String(_) | Value::Bool(_) => true,
        Value::Number(n) => n.as_f64().is_some_and(f64::is_finite),
        _ => false,
    }
}

pub(crate) fn read_preview_body(headers: &HeaderMap, body: &Bytes) -> Option<PreviewBody> {
    let value = json_object(headers, body, MAX_PREVIEW_BYTES, false)?;
    let source = text(&value, "source")?;
    let working = match source {
        "working" => Some(text(&value, "turnId").filter(|id| is_uuid(id))?.to_owned()),
        "draft" if !value.contains_key("turnId") => None,
        _ => return None,
    };
    if value.len() != if working.is_some() { 4 } else { 3 } {
        return None;
    }
    let slug = text(&value, "slug").filter(|s| js_len(s) <= 64 && is_page_slug(s));
    let region = text(&value, "region").filter(|r| js_len(r) <= 128 && is_region(r));
    let (slug, region) = match (slug, region, value.get("slug"), value.get("region")) {
        (Some(slug), _, _, None) => (Some(slug.to_owned()), None),
        (_, Some(region), None, _) => (None, Some(region.to_owned())),
        _ => return None,
    };
    let page_context = value.get("pageContext")?.as_object()?;
    if page_context.len() > MAX_CONTEXT_MEMBERS || !page_context.values().all(scalar) {
        return None;
    }
    Some(PreviewBody {
        working,
        slug,
        region,
        page_context: page_context.clone(),
    })
}
