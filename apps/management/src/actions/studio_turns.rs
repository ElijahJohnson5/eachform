//! Studio turns by their browser-made ids (E3-b, ADR-0029). The host relay registers a model turn
//! as running under a two-minute lease and renews it while it streams; the turn id is the save's
//! idempotency key, so a retried save stores the turn once and a lost answer can be looked up.
//! A turn whose lease ran out, or that the administrator stopped, has failed: it is never saved
//! afterwards. A saved turn keeps the batches it applied and the batches that undo it, which the
//! relay reads back for Undo. One model turn runs per conversation at a time, and no draft of a
//! conversation is built while one runs (nothing provisional is ever published).

use laravel::db;
use laravel::model::{create, update};
use laravel::str::Uuid;
use laravel::time::{Dates, Timestamp, ToSpan};
use serde::Deserialize;
use serde_json::{Value, json};

use crate::actions::publication_requests::lock_scope;
use crate::actions::studio::Principal;
use crate::actions::studio_conversations::in_scope;
use crate::models::{StudioAuthoringTurn, StudioConversation, TurnKind, TurnStatus};
use crate::support::errors::{OrNotFound, Refusal};

/// How long a running turn lives without a renewal.
pub const LEASE_SECONDS: i64 = 120;
pub const MAX_LEASE_BYTES: usize = 256;

/// `POST …/turns/{turn}/lease`: register or renew a running turn.
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Lease {
    pub kind: TurnKind,
}

/// What a saved turn applied and how to undo it (checked by `studio_conversation_input`).
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct TurnFacts {
    pub kind: TurnKind,
    pub batches: Vec<Value>,
    pub inverse: Option<Vec<Value>>,
    pub changes: Vec<String>,
    pub undoes: Option<Uuid>,
}

/// Whether a running turn still holds its lease.
fn live(turn: &StudioAuthoringTurn) -> bool {
    turn.status == TurnStatus::Running
        && turn
            .lease_expires_at
            .is_some_and(|expires| expires > laravel::now().timestamp())
}

/// A turn as the relay reads it; a running turn whose lease ran out reads as failed.
pub fn view(turn: &StudioAuthoringTurn) -> Value {
    let (status, failure) = match turn.status {
        TurnStatus::Running if !live(turn) => ("failed", Some("expired")),
        TurnStatus::Running => ("running", None),
        TurnStatus::Saved => ("saved", None),
        TurnStatus::Failed => ("failed", turn.failure.as_deref()),
    };
    json!({
        "turnId": turn.turn_id,
        "kind": turn.kind,
        "status": status,
        "failure": failure,
        "version": turn.conversation_version,
        "leaseExpiresAt": if status == "running" { turn.lease_expires_at.map(|at| at.to_string()) } else { None },
        "changes": turn.changes,
        "undoes": turn.undoes,
        "inverse": if status == "saved" { turn.inverse.clone() } else { None },
    })
}

async fn find(conversation_id: Uuid, turn_id: Uuid) -> laravel::Result<Option<StudioAuthoringTurn>> {
    StudioAuthoringTurn::query()
        .filter(StudioAuthoringTurn::conversation_id.eq(conversation_id) & StudioAuthoringTurn::turn_id.eq(turn_id))
        .first()
        .await
}

/// Locks the principal's conversation for this transaction (another tenant's is not found).
async fn locked(principal: &Principal, id: Uuid) -> laravel::Result<StudioConversation> {
    lock_scope(principal).await?;
    let tenant_id = principal.tenant_id;
    db::query!("SELECT id FROM studio_conversations WHERE id = {id} AND tenant_id = {tenant_id} FOR UPDATE")
        .select_one()
        .await?
        .or_not_found()?;
    in_scope(principal, id).await
}

fn ended(turn: &StudioAuthoringTurn) -> laravel::Error {
    Refusal::with(
        "turn_ended",
        "Studio's last change wasn't saved: it stopped before it finished. Nothing was changed.",
        json!({ "turn": view(turn) }),
    )
}

/// A model turn of this conversation (other than `except`) that still holds its lease.
async fn running_model_turn(conversation_id: Uuid, except: Option<Uuid>) -> laravel::Result<bool> {
    let running = StudioAuthoringTurn::query()
        .filter(
            StudioAuthoringTurn::conversation_id.eq(conversation_id)
                & StudioAuthoringTurn::kind.eq(TurnKind::Model)
                & StudioAuthoringTurn::status.eq(TurnStatus::Running),
        )
        .get()
        .await?;
    Ok(running.iter().any(|turn| live(turn) && Some(turn.turn_id) != except))
}

/// Registers a running turn, or renews its lease.
pub async fn lease(principal: &Principal, id: Uuid, turn_id: Uuid, lease: Lease) -> laravel::Result<Value> {
    Box::pin(db::transaction(async |_| {
        let conversation = locked(principal, id).await?;
        let expires = laravel::now().plus(LEASE_SECONDS.seconds()).timestamp();
        if let Some(mut turn) = find(conversation.id, turn_id).await? {
            if turn.kind != lease.kind {
                return Err(Refusal::plain("invalid_turn", "This turn id belongs to another kind of turn."));
            }
            if !live(&turn) {
                return Err(if turn.status == TurnStatus::Saved {
                    Refusal::with("turn_saved", "This change is already saved.", json!({ "turn": view(&turn) }))
                } else {
                    ended(&turn)
                });
            }
            update!(turn {
                lease_expires_at: Some(expires)
            })
            .await?;
            return Ok(view(&turn));
        }
        if lease.kind == TurnKind::Model && running_model_turn(conversation.id, None).await? {
            return Err(Refusal::plain(
                "turn_running",
                "Studio is already working on a request in this conversation, maybe in another window. Wait for it to finish, or stop it there.",
            ));
        }
        let turn = create!(StudioAuthoringTurn {
            conversation_id: conversation.id,
            turn_id,
            kind: lease.kind,
            status: TurnStatus::Running,
            lease_expires_at: Some(expires),
            batches: json!([]),
            changes: json!([]),
        })
        .await?;
        Ok(view(&turn))
    }))
    .await
}

/// `GET …/turns/{turn}`: saved, running or failed; another tenant's or an unknown turn is not found.
pub async fn show(principal: &Principal, id: Uuid, turn_id: Uuid) -> laravel::Result<Value> {
    let conversation = in_scope(principal, id).await?;
    let turn = find(conversation.id, turn_id).await?.or_not_found()?;
    Ok(view(&turn))
}

/// Stops a running turn: it can no longer be saved. A saved turn stays saved (409).
pub async fn cancel(principal: &Principal, id: Uuid, turn_id: Uuid) -> laravel::Result<Value> {
    Box::pin(db::transaction(async |_| {
        let conversation = locked(principal, id).await?;
        let mut turn = find(conversation.id, turn_id).await?.or_not_found()?;
        match turn.status {
            TurnStatus::Saved => Err(Refusal::with(
                "turn_saved",
                "This change was saved before it could be stopped.",
                json!({ "turn": view(&turn) }),
            )),
            TurnStatus::Failed => Ok(view(&turn)),
            TurnStatus::Running => {
                update!(turn {
                    status: TurnStatus::Failed,
                    failure: Some("stopped".to_owned()),
                    lease_expires_at: None::<Timestamp>,
                })
                .await?;
                Ok(view(&turn))
            }
        }
    }))
    .await
}

/// What a save with `turn_id` may do: store it, or answer with the conversation as it is (the turn
/// was saved already: a retried save).
#[derive(Debug)]
pub enum Admission {
    Store(Option<Box<StudioAuthoringTurn>>),
    AlreadySaved,
}

/// Checks a save's turn id inside the save's transaction (the conversation is locked).
pub async fn admit(conversation: &StudioConversation, turn_id: Option<Uuid>) -> laravel::Result<Admission> {
    let Some(turn_id) = turn_id else {
        return Ok(Admission::Store(None));
    };
    match find(conversation.id, turn_id).await? {
        Some(turn) if turn.status == TurnStatus::Saved => Ok(Admission::AlreadySaved),
        Some(turn) if live(&turn) => Ok(Admission::Store(Some(Box::new(turn)))),
        Some(turn) => Err(ended(&turn)),
        None => Ok(Admission::Store(None)),
    }
}

/// No model turn of the conversation may run while one of its drafts is built or published.
pub async fn require_idle(conversation: &StudioConversation) -> laravel::Result<()> {
    if running_model_turn(conversation.id, None).await? {
        return Err(Refusal::plain(
            "turn_running",
            "Studio is still working on a change. Build or publish once it has finished: only saved drafts are built.",
        ));
    }
    Ok(())
}

/// Records a saved turn (in the save's transaction).
pub async fn saved(
    conversation: &StudioConversation,
    turn_id: Uuid,
    running: Option<Box<StudioAuthoringTurn>>,
    facts: &TurnFacts,
    version: i64,
    draft_version: Option<i64>,
) -> laravel::Result<()> {
    let batches = Value::Array(facts.batches.clone());
    let inverse = facts.inverse.clone().map(Value::Array);
    let changes = json!(facts.changes);
    match running {
        Some(turn) => {
            let mut turn = *turn;
            update!(turn {
                status: TurnStatus::Saved,
                lease_expires_at: None::<Timestamp>,
                conversation_version: Some(version),
                draft_version,
                batches,
                inverse,
                changes,
                undoes: facts.undoes,
            })
            .await?;
        }
        None => {
            create!(StudioAuthoringTurn {
                conversation_id: conversation.id,
                turn_id,
                kind: facts.kind,
                status: TurnStatus::Saved,
                conversation_version: Some(version),
                draft_version,
                batches,
                inverse,
                changes,
                undoes: facts.undoes,
            })
            .await?;
        }
    }
    Ok(())
}

/// Whether `undone` is a saved, undoable turn of the conversation.
pub async fn undoable(conversation: &StudioConversation, undone: Uuid) -> laravel::Result<bool> {
    Ok(find(conversation.id, undone)
        .await?
        .is_some_and(|turn| turn.status == TurnStatus::Saved && turn.inverse.is_some()))
}

/// The conversation's saved turns, oldest first, as its history.
pub async fn history(conversation: &StudioConversation) -> laravel::Result<Vec<Value>> {
    let turns = StudioAuthoringTurn::query()
        .filter(
            StudioAuthoringTurn::conversation_id.eq(conversation.id)
                & StudioAuthoringTurn::status.eq(TurnStatus::Saved),
        )
        .order_by(StudioAuthoringTurn::conversation_version.asc())
        .get()
        .await?;
    Ok(turns
        .iter()
        .map(|turn| {
            json!({
                "turnId": turn.turn_id,
                "kind": turn.kind,
                "version": turn.conversation_version,
                "changes": turn.changes,
                "undoes": turn.undoes,
                "undoable": turn.inverse.is_some(),
            })
        })
        .collect())
}
