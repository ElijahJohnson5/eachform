//! A control-plane conversation, checked member by member as the TS relay's `readConversation`
//! does (`studio-authoring.ts`, `studio-authoring-base.ts`, `studio-candidates.ts`): for the
//! host's own tenant, the asked id, and every member of the expected shape. The result is the
//! normalized conversation the engine gets (a blank feature's base is [`blank_base`], absent
//! history and candidates are empty), byte for byte what a TS host's engine would see.

use serde_json::{Map, Value, json};

use super::patterns::{count, is_code, is_digest, is_slug, is_uuid, js_len, keys, text};
use crate::context::TrustedContext;

const MAX_TURNS: usize = 128;
const MAX_NAME: usize = 200;
const MAX_TEXT: usize = 2000;
const MAX_VERSION: usize = 64;
const MAX_CANDIDATES: usize = 10;
const MAX_LINES: usize = 200;
const MAX_LINE: usize = 600;
const CAUSES: [&str; 5] = [
    "published",
    "restored",
    "provider_restored",
    "provider_disabled",
    "provider_installed",
];

type Object = Map<String, Value>;

/// A member's value, `null` when absent (a `Map` index would panic).
pub(crate) fn member(object: &Object, name: &str) -> Value {
    object.get(name).cloned().unwrap_or(Value::Null)
}

/// What a new feature's conversation carries as its base (ADR-0033).
pub(crate) fn blank_base() -> Value {
    let zero = format!("sha256:{}", "0".repeat(64));
    json!({
        "version": "0.0.0",
        "artifactDigest": zero,
        "manifestDigest": zero,
        "installedAt": null,
        "origin": { "kind": "provider" },
        "plan": null,
        "problem": null,
    })
}

fn digest(value: Option<&Value>) -> bool {
    value.and_then(Value::as_str).is_some_and(is_digest)
}

fn digest_or_null(value: Option<&Value>) -> bool {
    matches!(value, Some(Value::Null)) || digest(value)
}

fn version_text(value: Option<&Value>) -> bool {
    value
        .and_then(Value::as_str)
        .is_some_and(|v| !v.is_empty() && js_len(v) <= MAX_VERSION)
}

fn positive(value: Option<&Value>) -> bool {
    value.and_then(count).is_some_and(|n| n >= 1)
}

fn is_count(value: Option<&Value>) -> bool {
    value.and_then(count).is_some()
}

fn read_origin(value: Option<&Value>) -> Option<Value> {
    let origin = value?.as_object()?;
    let kind = text(origin, "kind");
    if kind == Some("provider") {
        return (keys(origin) == "kind").then(|| json!({ "kind": "provider" }));
    }
    let valid = kind == Some("studio_draft")
        && keys(origin) == "conversation,draftVersion,kind,manifestDigest,planDigest"
        && text(origin, "conversation").is_some_and(is_uuid)
        && positive(origin.get("draftVersion"))
        && digest(origin.get("planDigest"))
        && digest(origin.get("manifestDigest"));
    valid.then(|| Value::Object(origin.clone()))
}

fn read_problem(value: Option<&Value>) -> Option<Value> {
    match value? {
        Value::Null => Some(Value::Null),
        Value::Object(problem) => {
            let code = text(problem, "code").filter(|c| is_code(c))?;
            let message =
                text(problem, "message").filter(|m| !m.is_empty() && js_len(m) <= MAX_TEXT)?;
            Some(json!({ "code": code, "message": message }))
        }
        _ => None,
    }
}

/// A conversation's base, checked.
pub(crate) fn read_base(value: Option<&Value>) -> Option<Value> {
    let base = value?.as_object()?;
    let origin = read_origin(base.get("origin"))?;
    let problem = read_problem(base.get("problem"))?;
    let installed_at = base.get("installedAt")?;
    let plan = base.get("plan")?;
    let valid = version_text(base.get("version"))
        && digest(base.get("artifactDigest"))
        && digest(base.get("manifestDigest"))
        && (installed_at.is_null()
            || installed_at
                .as_str()
                .is_some_and(|at| js_len(at) <= MAX_VERSION))
        && (plan.is_null() || plan.is_object());
    if !valid {
        return None;
    }
    let provider = origin["kind"] == "provider";
    // A problem only for a Studio-published base, and never with a plan.
    if (provider && !problem.is_null()) || (!provider && !plan.is_null() && !problem.is_null()) {
        return None;
    }
    if !provider && origin["manifestDigest"] != member(base, "manifestDigest") {
        return None;
    }
    Some(json!({
        "version": member(base, "version"),
        "artifactDigest": member(base, "artifactDigest"),
        "manifestDigest": member(base, "manifestDigest"),
        "installedAt": installed_at,
        "origin": origin,
        "plan": plan,
        "problem": problem,
    }))
}

/// The installation now: `Some(Null)` when not installed, `None` when malformed.
pub(crate) fn read_installed(value: Option<&Value>) -> Option<Value> {
    let installed = match value? {
        Value::Null => return Some(Value::Null),
        Value::Object(installed) => installed,
        _ => return None,
    };
    let origin = installed.get("origin")?.as_object()?;
    let valid = digest(installed.get("artifactDigest"))
        && version_text(installed.get("version"))
        && text(installed, "cause").is_some_and(|cause| CAUSES.contains(&cause));
    if !valid {
        return None;
    }
    let origin = match text(origin, "kind") {
        Some("provider") => json!({ "kind": "provider" }),
        Some("studio_draft") if positive(origin.get("draftVersion")) => {
            json!({ "kind": "studio_draft", "draftVersion": member(origin, "draftVersion") })
        }
        _ => return None,
    };
    Some(json!({
        "artifactDigest": member(installed, "artifactDigest"),
        "version": member(installed, "version"),
        "origin": origin,
        "cause": member(installed, "cause"),
    }))
}

fn read_turn(value: &Value) -> Option<Value> {
    let turn = value.as_object()?;
    let turn_id = turn.get("turnId");
    let valid = is_count(turn.get("seq"))
        && matches!(text(turn, "author"), Some("admin" | "studio"))
        && text(turn, "kind").is_some_and(is_code)
        && turn.get("body").is_some_and(Value::is_object)
        && is_count(turn.get("version"))
        && match turn_id {
            None | Some(Value::Null) => true,
            Some(id) => id.as_str().is_some_and(is_uuid),
        };
    if !valid {
        return None;
    }
    let mut out = Object::new();
    for name in ["seq", "author", "kind", "body", "version"] {
        out.insert(name.to_owned(), member(turn, name));
    }
    if let Some(Value::String(id)) = turn_id {
        out.insert("turnId".to_owned(), Value::String(id.clone()));
    }
    Some(Value::Object(out))
}

/// Changelog lines: at most 200 strings of at most 600 characters.
pub(crate) fn read_lines(value: Option<&Value>) -> Option<Vec<Value>> {
    let lines = value?.as_array()?;
    let valid = lines.len() <= MAX_LINES
        && lines
            .iter()
            .all(|line| line.as_str().is_some_and(|l| js_len(l) <= MAX_LINE));
    valid.then(|| lines.clone())
}

fn read_history(value: Option<&Value>) -> Option<Value> {
    let Some(value) = value else {
        return Some(json!([]));
    };
    let entries = value.as_array().filter(|e| e.len() <= MAX_TURNS)?;
    let mut out = Vec::with_capacity(entries.len());
    for entry in entries {
        let entry = entry.as_object()?;
        let changes = read_lines(entry.get("changes"))?;
        let undoes = entry.get("undoes")?;
        let valid = text(entry, "turnId").is_some_and(is_uuid)
            && matches!(text(entry, "kind"), Some("model" | "edit"))
            && is_count(entry.get("version"))
            && (undoes.is_null() || undoes.as_str().is_some_and(is_uuid))
            && entry.get("undoable").is_some_and(Value::is_boolean);
        if !valid {
            return None;
        }
        out.push(json!({
            "turnId": member(entry, "turnId"),
            "kind": member(entry, "kind"),
            "version": member(entry, "version"),
            "changes": changes,
            "undoes": undoes,
            "undoable": member(entry, "undoable"),
        }));
    }
    Some(Value::Array(out))
}

fn read_draft(value: Option<&Value>) -> Option<Value> {
    let draft = match value? {
        Value::Null => return Some(Value::Null),
        Value::Object(draft) => draft,
        _ => return None,
    };
    let valid = is_count(draft.get("version"))
        && draft.get("plan").is_some_and(Value::is_object)
        && ["planDigest", "manifestDigest", "briefDigest"]
            .iter()
            .all(|name| digest(draft.get(*name)));
    valid.then(|| {
        let mut out = Object::new();
        for name in [
            "version",
            "plan",
            "planDigest",
            "manifestDigest",
            "briefDigest",
        ] {
            out.insert(name.to_owned(), member(draft, name));
        }
        Value::Object(out)
    })
}

fn read_candidate(value: &Value) -> Option<Value> {
    let candidate = value.as_object()?;
    let build = candidate.get("build")?.as_object()?;
    let null_or = |name: &str, test: fn(&str) -> bool| match candidate.get(name) {
        Some(Value::Null) => true,
        Some(Value::String(s)) => test(s),
        _ => false,
    };
    let valid = text(candidate, "id").is_some_and(is_uuid)
        && is_count(candidate.get("draftVersion"))
        && digest(candidate.get("planDigest"))
        && digest(candidate.get("manifestDigest"))
        && matches!(
            text(candidate, "state"),
            Some("building" | "ready" | "failed")
        )
        && text(build, "id").is_some_and(is_uuid)
        && text(build, "state").is_some_and(is_code)
        && digest_or_null(candidate.get("artifactDigest"))
        && digest_or_null(candidate.get("reportDigest"))
        && null_or("offer", is_uuid)
        && null_or("code", is_code)
        && null_or("reason", |r| js_len(r) <= MAX_TEXT)
        && matches!(
            candidate.get("publication"),
            Some(Value::Null | Value::Object(_))
        );
    valid.then(|| {
        let mut out = Object::new();
        for name in [
            "id",
            "draftVersion",
            "planDigest",
            "manifestDigest",
            "state",
            "artifactDigest",
            "reportDigest",
            "offer",
            "code",
            "reason",
            "publication",
        ] {
            out.insert(name.to_owned(), member(candidate, name));
        }
        out.insert(
            "build".to_owned(),
            json!({ "id": member(build, "id"), "state": member(build, "state") }),
        );
        Value::Object(out)
    })
}

fn read_candidates(value: Option<&Value>) -> Option<Value> {
    let Some(value) = value else {
        return Some(json!([]));
    };
    let items = value.as_array().filter(|i| i.len() <= MAX_CANDIDATES)?;
    items
        .iter()
        .map(read_candidate)
        .collect::<Option<Vec<Value>>>()
        .map(Value::Array)
}

/// How a conversation started and what it starts from; `None` if malformed.
fn read_extras(value: &Object) -> Option<Object> {
    let start = value.get("start");
    let name = value.get("name");
    let owner = value.get("owner");
    let fixtures = value.get("fixtures");
    let valid = matches!(
        start.and_then(Value::as_str),
        None | Some("installed" | "blank")
    ) && (start.is_none() || start.is_some_and(Value::is_string))
        && match name {
            None | Some(Value::Null) => true,
            Some(Value::String(n)) => !n.is_empty() && js_len(n) <= MAX_NAME,
            _ => false,
        }
        && matches!(
            owner.and_then(Value::as_str),
            None | Some("tenant" | "provider")
        )
        && (owner.is_none() || owner.is_some_and(Value::is_string))
        && matches!(fixtures, None | Some(Value::Null | Value::Object(_)))
        && !(start.and_then(Value::as_str) == Some("blank")
            && owner.and_then(Value::as_str) != Some("tenant"));
    if !valid {
        return None;
    }
    let mut out = Object::new();
    for (key, member) in [
        ("start", start),
        ("name", name),
        ("owner", owner),
        ("fixtures", fixtures),
    ] {
        if let Some(member) = member {
            out.insert(key.to_owned(), member.clone());
        }
    }
    Some(out)
}

/// A control-plane conversation, checked for `context`'s tenant and the asked `id` (when given).
pub(crate) fn read_conversation(
    value: Option<&Object>,
    context: &TrustedContext,
    id: Option<&str>,
) -> Option<Value> {
    let value = value?;
    let extras = read_extras(value)?;
    let blank = extras.get("start").and_then(Value::as_str) == Some("blank");
    let base = if blank && value.get("base") == Some(&Value::Null) {
        blank_base()
    } else {
        read_base(value.get("base"))?
    };
    // A new feature starts from nothing; once published (installed), the engine refuses it.
    if blank && value.get("base") != Some(&Value::Null) {
        return None;
    }
    let installed = read_installed(value.get("installed"))?;
    let draft = read_draft(value.get("draft"))?;
    let candidates = read_candidates(value.get("candidates"))?;
    let history = read_history(value.get("history"))?;
    let turns = value
        .get("turns")?
        .as_array()
        .filter(|t| t.len() <= MAX_TURNS)?;
    let turns = turns
        .iter()
        .map(read_turn)
        .collect::<Option<Vec<Value>>>()?;
    let pins = value.get("pins")?.as_object()?;
    let conversation_id = text(value, "id").filter(|c| is_uuid(c))?;
    let valid = id.is_none_or(|id| id == conversation_id)
        && text(value, "tenant") == Some(context.tenant_id.as_str())
        && text(value, "feature").is_some_and(is_slug)
        && is_count(value.get("version"))
        && matches!(
            text(value, "state"),
            Some("open" | "clarifying" | "previewing")
        )
        && digest(pins.get("catalog"))
        && digest(pins.get("contract"))
        && is_count(value.get("authorTurns"))
        && is_count(value.get("maxAuthorTurns"));
    if !valid {
        return None;
    }
    let mut out = Object::new();
    for name in ["id", "tenant", "feature", "version", "state"] {
        out.insert(name.to_owned(), member(value, name));
    }
    out.extend(extras);
    out.insert("base".to_owned(), base);
    out.insert("installed".to_owned(), installed);
    out.insert(
        "pins".to_owned(),
        json!({ "catalog": member(pins, "catalog"), "contract": member(pins, "contract") }),
    );
    for name in ["authorTurns", "maxAuthorTurns"] {
        out.insert(name.to_owned(), member(value, name));
    }
    out.insert("turns".to_owned(), Value::Array(turns));
    out.insert("draft".to_owned(), draft);
    out.insert("candidates".to_owned(), candidates);
    out.insert("history".to_owned(), history);
    Some(Value::Object(out))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::context::Actor;

    fn d(c: char) -> String {
        format!("sha256:{}", c.to_string().repeat(64))
    }

    fn stored() -> Object {
        json!({
            "id": "01980000-0000-7000-8000-0000000000aa",
            "tenant": "tenant-a",
            "feature": "equipment-management",
            "version": 2,
            "state": "open",
            "base": {
                "version": "1.0.0", "artifactDigest": d('a'), "manifestDigest": d('b'),
                "installedAt": null, "origin": { "kind": "provider" }, "plan": null,
                "problem": null
            },
            "installed": null,
            "pins": { "catalog": d('c'), "contract": d('d'), "extra": 1 },
            "authorTurns": 0,
            "maxAuthorTurns": 20,
            "turns": [{ "seq": 1, "author": "admin", "kind": "message", "body": {}, "version": 1, "turnId": null }],
            "draft": null,
            "unknown": true
        })
        .as_object()
        .cloned()
        .unwrap_or_default()
    }

    #[test]
    fn normalizes_and_scopes() {
        let context = TrustedContext::new("tenant-a", Actor::new("admin-a", ["admin"]));
        let read = read_conversation(Some(&stored()), &context, None).unwrap_or_default();
        assert_eq!(
            read["pins"],
            json!({ "catalog": d('c'), "contract": d('d') })
        );
        assert_eq!(read["history"], json!([]));
        assert_eq!(read["turns"][0].get("turnId"), None);
        assert_eq!(read.get("unknown"), None);
        let other = TrustedContext::new("tenant-b", Actor::new("admin-a", ["admin"]));
        assert_eq!(read_conversation(Some(&stored()), &other, None), None);
        let mut blank = stored();
        blank.insert("start".to_owned(), json!("blank"));
        blank.insert("owner".to_owned(), json!("tenant"));
        assert_eq!(read_conversation(Some(&blank), &context, None), None);
        blank.insert("base".to_owned(), Value::Null);
        let read = read_conversation(Some(&blank), &context, None).unwrap_or_default();
        assert_eq!(read["base"], blank_base());
    }
}
