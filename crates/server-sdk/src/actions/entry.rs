//! One stored action result (the TS SDK's idempotency entry, the same canonical JSON): its
//! state, who ran it with which input, and until when it is retained.

use eachform_protocol::canonical_json;
use serde_json::{Value, json};

use super::idempotency::IDEMPOTENCY_TTL_MS;

/// The state of an entry.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum EntryState {
    Pending,
    Completed,
    Unknown,
}

impl EntryState {
    const fn as_str(self) -> &'static str {
        match self {
            Self::Pending => "pending",
            Self::Completed => "completed",
            Self::Unknown => "unknown",
        }
    }
}

/// An entry as stored.
#[derive(Debug, Clone, PartialEq)]
pub(crate) struct Entry {
    pub(crate) state: EntryState,
    pub(crate) actor_id: String,
    pub(crate) input_digest: String,
    /// Unix ms: the end of a pending lease, else of retention.
    pub(crate) expires_at: f64,
    pub(crate) output: Option<Value>,
}

impl Entry {
    /// A new entry (times this SDK took from its clock are integers).
    pub(crate) fn new(
        state: EntryState,
        actor_id: &str,
        input_digest: &str,
        expires_at: u64,
        output: Option<Value>,
    ) -> Self {
        Self {
            state,
            actor_id: actor_id.to_owned(),
            input_digest: input_digest.to_owned(),
            #[allow(clippy::cast_precision_loss)] // unix ms fit a double exactly
            expires_at: expires_at as f64,
            output,
        }
    }

    pub(crate) fn retained_until(&self) -> f64 {
        #[allow(clippy::cast_precision_loss)]
        let ttl = IDEMPOTENCY_TTL_MS as f64;
        match self.state {
            EntryState::Pending => self.expires_at + ttl,
            _ => self.expires_at,
        }
    }

    /// The state at `now`: a pending entry past its lease is `unknown`.
    pub(crate) fn state_at(&self, now: u64) -> EntryState {
        #[allow(clippy::cast_precision_loss)]
        let now = now as f64;
        if self.state == EntryState::Pending && self.expires_at <= now {
            EntryState::Unknown
        } else {
            self.state
        }
    }

    pub(crate) fn encode(&self) -> Result<Vec<u8>, String> {
        let mut value = json!({
            "state": self.state.as_str(),
            "actorId": self.actor_id,
            "inputDigest": self.input_digest,
            "expiresAt": number(self.expires_at),
        });
        if let (Some(output), Value::Object(members)) = (&self.output, &mut value) {
            members.insert("output".to_owned(), output.clone());
        }
        canonical_json(&value).map_err(|e| e.to_string())
    }

    pub(crate) fn decode(bytes: &[u8]) -> Result<Self, String> {
        let value: Value = serde_json::from_slice(bytes)
            .map_err(|_| "stored idempotency entry is not JSON".to_owned())?;
        let malformed = || "stored idempotency entry is malformed".to_owned();
        let state = match value["state"].as_str() {
            Some("pending") => EntryState::Pending,
            Some("completed") => EntryState::Completed,
            Some("unknown") => EntryState::Unknown,
            _ => return Err(malformed()),
        };
        Ok(Self {
            state,
            actor_id: value["actorId"].as_str().ok_or_else(malformed)?.to_owned(),
            input_digest: value["inputDigest"]
                .as_str()
                .ok_or_else(malformed)?
                .to_owned(),
            expires_at: value["expiresAt"].as_f64().ok_or_else(malformed)?,
            output: value.get("output").cloned(),
        })
    }
}

/// An integral double as an integer (as `JSON.stringify` writes it), else as it is.
fn number(value: f64) -> Value {
    #[allow(clippy::cast_possible_truncation, clippy::cast_precision_loss)]
    let integral = value.fract() == 0.0 && value.abs() < 9_007_199_254_740_992.0;
    if integral {
        #[allow(clippy::cast_possible_truncation)]
        return json!(value as i64);
    }
    json!(value)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn entries_round_trip_and_age() {
        let entry = Entry::new(EntryState::Pending, "u", "sha256:x", 1000, None);
        let decoded = Entry::decode(&entry.encode().unwrap_or_default()).ok();
        assert_eq!(decoded.as_ref(), Some(&entry));
        assert_eq!(entry.state_at(999), EntryState::Pending);
        assert_eq!(entry.state_at(1000), EntryState::Unknown);
        assert!(Entry::decode(b"{}").is_err());
        assert_eq!(
            String::from_utf8(entry.encode().unwrap_or_default()).ok(),
            Some(
                r#"{"actorId":"u","expiresAt":1000,"inputDigest":"sha256:x","state":"pending"}"#
                    .to_owned()
            )
        );
    }
}
