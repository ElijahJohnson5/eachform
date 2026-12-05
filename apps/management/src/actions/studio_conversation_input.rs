//! What a Studio authoring turn may store (ADR-0023). The host's engine is trusted to have run the
//! model and the plan checker, but the control plane still bounds every member, accepts only the
//! known reply kinds, and requires a draft to be a schema-valid feature plan for the
//! conversation's feature, pinned to the conversation's catalog and contract, whose digest is the
//! one claimed.

use eachform_protocol::Document;
use serde::Deserialize;
use serde_json::Value;

use crate::actions::studio_conversations::Turn;
use crate::actions::studio_turns::TurnFacts;
use crate::models::{ConversationState, TurnKind};
use crate::support::digest;
use crate::support::errors::Refusal;

const MAX_MESSAGE_CHARS: usize = 2000;
const MAX_REPLY_BYTES: usize = 16 * 1024;
const MAX_PLAN_BYTES: usize = 64 * 1024;
/// Operation batches (ADR-0029) a turn may record, and their size; the batches that undo it.
const MAX_BATCHES: usize = 16;
const MAX_BATCH_OPS: usize = 40;
const MAX_BATCHES_BYTES: usize = 160 * 1024;
const MAX_INVERSE_BYTES: usize = 96 * 1024;
const MAX_CHANGE_LINES: usize = 200;
const MAX_CHANGE_CHARS: usize = 600;

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Message {
    pub text: String,
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct TurnReply {
    pub kind: String,
    pub body: Value,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Draft {
    pub plan: Value,
    pub plan_digest: String,
    pub manifest_digest: String,
    pub brief_digest: String,
}

fn invalid(message: impl Into<String>) -> laravel::Error {
    Refusal::plain("invalid_draft", message)
}

/// Checks a turn against the conversation's feature and pins.
pub fn check(turn: &Turn, feature: &str, catalog: &str, contract: &str) -> laravel::Result<()> {
    check_facts(turn)?;
    let edit = turn.turn.as_ref().is_some_and(|facts| facts.kind == TurnKind::Edit);
    match (&turn.message, edit) {
        (Some(message), false) => {
            let text = message.text.trim();
            if text.is_empty() || message.text.chars().count() > MAX_MESSAGE_CHARS {
                return Err(invalid(format!("A request is 1 to {MAX_MESSAGE_CHARS} characters.")));
            }
        }
        (None, true) => {
            if turn.reply.kind != "edit" || turn.draft.is_none() || turn.state != ConversationState::Previewing {
                return Err(invalid("A direct edit saves a draft, and only that."));
            }
        }
        _ => return Err(invalid("A request has a message; a direct edit has none.")),
    }
    let kind = turn.reply.kind.as_str();
    let known = if edit {
        kind == "edit"
    } else {
        matches!(kind, "clarification" | "draft" | "unsupported" | "invalid")
    };
    if !known {
        return Err(invalid("Unknown Studio reply."));
    }
    if !turn.reply.body.is_object() || digest::canonical(&turn.reply.body)?.len() > MAX_REPLY_BYTES {
        return Err(invalid(format!(
            "A Studio reply is a JSON object of at most {MAX_REPLY_BYTES} bytes."
        )));
    }
    let expected_state = match kind {
        "clarification" => Some(ConversationState::Clarifying),
        "draft" => Some(ConversationState::Previewing),
        _ => None,
    };
    if expected_state.is_some_and(|state| state != turn.state) {
        return Err(invalid("The conversation state does not follow from the reply."));
    }
    match (&turn.draft, kind) {
        (None, "draft" | "edit") | (Some(_), "clarification" | "unsupported" | "invalid") => {
            Err(invalid("Only a draft reply carries a draft."))
        }
        (Some(draft), _) => check_draft(draft, feature, catalog, contract),
        (None, _) => Ok(()),
    }
}

/// A batch as stored: `{ "opsVersion": 1, "ops": [1..=40 objects] }` (the engine parses its
/// operations again whenever it reads it back).
fn batch_shape(batch: &Value) -> bool {
    batch.as_object().is_some_and(|members| {
        members.len() == 2
            && members.get("opsVersion") == Some(&Value::from(1))
            && members
                .get("ops")
                .and_then(Value::as_array)
                .is_some_and(|ops| (1..=MAX_BATCH_OPS).contains(&ops.len()) && ops.iter().all(Value::is_object))
    })
}

fn plain_line(line: &str) -> bool {
    !line.trim().is_empty() && line.chars().count() <= MAX_CHANGE_CHARS && !line.chars().any(char::is_control)
}

/// A turn id comes with what the turn applied, and the other way round; both are bounded.
fn check_facts(turn: &Turn) -> laravel::Result<()> {
    let Some(facts): Option<&TurnFacts> = turn.turn.as_ref() else {
        return if turn.turn_id.is_some() || turn.message.is_none() {
            Err(invalid("A turn with an id says what it applied."))
        } else {
            Ok(())
        };
    };
    if turn.turn_id.is_none() {
        return Err(invalid("A turn that says what it applied has an id."));
    }
    if facts.batches.len() > MAX_BATCHES
        || !facts.batches.iter().all(batch_shape)
        || digest::canonical(&facts.batches)?.len() > MAX_BATCHES_BYTES
    {
        return Err(invalid("A turn's operation batches are not in the stored form."));
    }
    if let Some(inverse) = &facts.inverse
        && (inverse.is_empty()
            || inverse.len() > MAX_BATCHES
            || !inverse.iter().all(batch_shape)
            || digest::canonical(inverse)?.len() > MAX_INVERSE_BYTES)
    {
        return Err(invalid("A turn's undo batches are not in the stored form."));
    }
    if facts.changes.len() > MAX_CHANGE_LINES || !facts.changes.iter().all(|line| plain_line(line)) {
        return Err(invalid(format!(
            "A turn has at most {MAX_CHANGE_LINES} change lines of 1 to {MAX_CHANGE_CHARS} characters."
        )));
    }
    if facts.undoes.is_some() && facts.kind != TurnKind::Edit {
        return Err(invalid("Only a direct edit undoes a turn."));
    }
    if facts.batches.is_empty() != turn.draft.is_none() {
        return Err(invalid("A turn that saves a draft says which batches made it."));
    }
    Ok(())
}

fn check_draft(draft: &Draft, feature: &str, catalog: &str, contract: &str) -> laravel::Result<()> {
    for value in [&draft.plan_digest, &draft.manifest_digest, &draft.brief_digest] {
        digest::require_digest(value)?;
    }
    if digest::canonical(&draft.plan)?.len() > MAX_PLAN_BYTES {
        return Err(invalid(format!("A draft plan is at most {MAX_PLAN_BYTES} bytes.")));
    }
    eachform_protocol::validate_value(Document::FeaturePlan, &draft.plan)
        .map_err(|error| invalid(format!("The draft is not a valid feature plan: {error}")))?;
    if draft.plan["feature"]["id"] != feature {
        return Err(invalid("A draft refines the conversation's feature only."));
    }
    if draft.plan["pins"]["catalog"] != catalog || draft.plan["pins"]["contract"] != contract {
        return Err(invalid(
            "The draft is not pinned to this conversation's catalog and contract.",
        ));
    }
    if digest::of_json(&draft.plan)? != draft.plan_digest {
        return Err(invalid("The draft's digest does not match its plan."));
    }
    Ok(())
}
