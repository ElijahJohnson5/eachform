//! The tenant's saved Studio drafts waiting to be published (D8), as the TS relay's
//! `studio-saved-drafts.ts`: `GET authoring/conversations`, for anyone who may draft or publish.
//! The control plane lists every conversation of the tenant whose saved draft still refines what
//! the tenant runs; the relay checks the answer is for the host's own tenant and passes each draft
//! on member by member. Who saved it is said only as `yours` or not.

use serde_json::{Map, Value, json};

use super::patterns::{count, is_slug, is_uuid, js_len, text};
use crate::context::TrustedContext;

/// At most the conversations a tenant keeps.
const MAX_SAVED_DRAFTS: usize = 50;
const MAX_NAME: usize = 200;

/// `^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$`.
fn is_time(value: &str) -> bool {
    let bytes = value.as_bytes();
    let digits = |range: std::ops::Range<usize>| {
        bytes
            .get(range)
            .is_some_and(|part| part.iter().all(u8::is_ascii_digit))
    };
    let at = |index: usize, byte: u8| bytes.get(index) == Some(&byte);
    let date_time = digits(0..4)
        && at(4, b'-')
        && digits(5..7)
        && at(7, b'-')
        && digits(8..10)
        && at(10, b'T')
        && digits(11..13)
        && at(13, b':')
        && digits(14..16)
        && at(16, b':')
        && digits(17..19);
    if !date_time {
        return false;
    }
    let mut rest = &value[19..];
    if let Some(fraction) = rest.strip_prefix('.') {
        let length = fraction.bytes().take_while(u8::is_ascii_digit).count();
        if !(1..=9).contains(&length) {
            return false;
        }
        rest = &fraction[length..];
    }
    if rest == "Z" {
        return true;
    }
    let zone = rest.as_bytes();
    zone.len() == 6
        && matches!(zone[0], b'+' | b'-')
        && zone[1..3].iter().all(u8::is_ascii_digit)
        && zone[3] == b':'
        && zone[4..6].iter().all(u8::is_ascii_digit)
}

fn read_one(value: &Value) -> Option<Value> {
    let draft = value.as_object()?;
    let conversation = text(draft, "conversation").filter(|id| is_uuid(id))?;
    let feature = text(draft, "feature").filter(|f| js_len(f) <= 80 && is_slug(f))?;
    let name = match draft.get("name") {
        Some(Value::Null) => Value::Null,
        Some(Value::String(name)) if !name.is_empty() && js_len(name) <= MAX_NAME => {
            json!(name)
        }
        _ => return None,
    };
    let version = draft
        .get("draftVersion")
        .and_then(count)
        .filter(|v| *v >= 1)?;
    let saved_at = text(draft, "savedAt").filter(|t| t.len() <= 64 && is_time(t))?;
    let yours = draft.get("yours").and_then(Value::as_bool)?;
    Some(json!({
        "conversation": conversation,
        "feature": feature,
        "name": name,
        "draftVersion": version,
        "savedAt": saved_at,
        "yours": yours,
    }))
}

/// The checked drafts of a control-plane answer for `context`'s tenant, or `None`.
pub(crate) fn read_saved_drafts(
    value: Option<&Map<String, Value>>,
    context: &TrustedContext,
) -> Option<Value> {
    let value = value?;
    if text(value, "tenant") != Some(context.tenant_id.as_str()) {
        return None;
    }
    let listed = value.get("drafts")?.as_array()?;
    if listed.len() > MAX_SAVED_DRAFTS {
        return None;
    }
    let drafts = listed.iter().map(read_one).collect::<Option<Vec<_>>>()?;
    Some(json!({ "drafts": drafts }))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::context::Actor;

    fn context() -> TrustedContext {
        TrustedContext::new("tenant-a", Actor::new("admin-a", ["admin"]))
    }

    fn saved() -> Value {
        json!({
            "conversation": "01980000-0000-7000-8000-0000000000aa",
            "feature": "equipment-management",
            "name": null,
            "draftVersion": 2,
            "savedAt": "2026-12-06T09:30:00.123456Z",
            "yours": false,
        })
    }

    fn read(drafts: &Value, tenant: &str) -> Option<Value> {
        let answer = json!({ "tenant": tenant, "drafts": drafts });
        read_saved_drafts(answer.as_object(), &context())
    }

    #[test]
    fn reads_drafts_strictly_for_the_host_tenant() {
        assert_eq!(
            read(&json!([saved()]), "tenant-a"),
            Some(json!({ "drafts": [saved()] }))
        );
        assert_eq!(read(&json!([saved()]), "tenant-b"), None);
        let mut extra = saved();
        extra["actor"] = json!("x");
        assert_eq!(
            read(&json!([extra]), "tenant-a"),
            Some(json!({ "drafts": [saved()] }))
        );
        for (key, bad) in [
            ("draftVersion", json!(0)),
            ("yours", json!("no")),
            ("savedAt", json!("yesterday")),
            ("savedAt", json!("2026-12-06T09:30:00.Z")),
            ("feature", json!("Not A Slug")),
            ("conversation", json!("c1")),
            ("name", json!("")),
        ] {
            let mut draft = saved();
            draft[key] = bad;
            assert_eq!(read(&json!([draft]), "tenant-a"), None, "{key}");
        }
    }

    #[test]
    fn reads_times_with_an_offset() {
        assert!(is_time("2026-12-06T09:30:00Z"));
        assert!(is_time("2026-12-06T09:30:00+01:00"));
        assert!(!is_time("2026-12-06 09:30:00Z"));
        assert!(!is_time("2026-12-06T09:30:00.1234567890Z"));
    }
}
