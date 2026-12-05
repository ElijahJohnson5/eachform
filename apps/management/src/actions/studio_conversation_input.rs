//! What a Studio authoring turn may store (ADR-0023). The host's engine is trusted to have run the
//! model and the plan checker, but the control plane still bounds every member, accepts only the
//! known reply kinds, and requires a draft to be a schema-valid feature plan for the
//! conversation's feature, pinned to the conversation's catalog and contract, whose digest is the
//! one claimed.

use eachform_protocol::Document;
use serde::Deserialize;
use serde_json::Value;

use crate::actions::studio_conversations::Turn;
use crate::models::ConversationState;
use crate::support::digest;
use crate::support::errors::Refusal;

const MAX_MESSAGE_CHARS: usize = 2000;
const MAX_REPLY_BYTES: usize = 16 * 1024;
const MAX_PLAN_BYTES: usize = 64 * 1024;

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
    let text = turn.message.text.trim();
    if text.is_empty() || turn.message.text.chars().count() > MAX_MESSAGE_CHARS {
        return Err(invalid(format!("A request is 1 to {MAX_MESSAGE_CHARS} characters.")));
    }
    let kind = turn.reply.kind.as_str();
    if !matches!(kind, "clarification" | "draft" | "unsupported" | "invalid") {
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
        (None, "draft") | (Some(_), "clarification" | "unsupported" | "invalid") => {
            Err(invalid("Only a draft reply carries a draft."))
        }
        (Some(draft), _) => check_draft(draft, feature, catalog, contract),
        (None, _) => Ok(()),
    }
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
