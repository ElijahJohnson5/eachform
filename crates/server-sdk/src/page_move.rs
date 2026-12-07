//! A board move (ADR-0038; the TS SDK's `page-move.ts`): one card of a page's board moved to
//! another column through the page submit route (`page-submit-request` with `move`). Everything
//! the route established first stays: same-origin protections, identity from the session, the
//! page re-resolved and admitted again, the host-side panel checks. Then:
//!
//! 1. the board by id, which must declare moves (`not_found` otherwise);
//! 2. **the render gate**: the page as it renders for this user now; the record must be one of
//!    the cards the board shows them, so a move never reaches a record they cannot see there;
//! 3. the stored record (never a value from the browser), at the version the browser saw
//!    (`version_conflict` with the current record and the refreshed page otherwise);
//! 4. a move of the board from the stored value to `to` (`transition_not_allowed` otherwise);
//! 5. the access class's `transition` on the record's **stored** anchor (`forbidden` or
//!    `unavailable`);
//! 6. only the board's field changes, validated and written with compare-and-set; the write's
//!    attempt tag comes from the idempotency key, so a transport retry finds its own write.
//!
//! Refusals carry the refreshed page so the browser shows where the card really is. Every write
//! and refusal is audited with the trigger `{ kind: 'board', id }`.

use bytes::Bytes;
use eachform_protocol::{FormSubmit, ResolvedPanel, TreeBoard, UiNode};
use http::Response;
use serde_json::{Map, Value};

use crate::browser::{RouteError, route_error};
use crate::panel_checks::{CheckedPanel, anchor_of, authorize_access};
use crate::panels::Scope;
use crate::server::Inner;
use crate::storage::StorageErrorCode;
use crate::submit::{conflict, object, refresh, submit_response, text};
use crate::submit_audit::{SubmitTrail, audit_submit};
use crate::submit_values::{attempt_tag, same_write, storage_failure};

/// One board move, as established by the page submit route.
pub(crate) struct MoveRequest<'a, H> {
    pub(crate) inner: &'a Inner<H>,
    pub(crate) scope: &'a Scope<'a, H>,
    pub(crate) value: &'a Value,
    pub(crate) panel: &'a ResolvedPanel,
    pub(crate) checked: &'a CheckedPanel<'a, H>,
    pub(crate) body: &'a Map<String, Value>,
    pub(crate) board: TreeBoard<'a>,
    pub(crate) trace_id: &'a str,
}

/// A stand-in form for storage failure mapping: a board has no fields to name.
fn board_form(id: &str) -> UiNode {
    UiNode::Form {
        id: id.to_owned(),
        submit: FormSubmit {
            save_record: None,
            create_record: None,
            then_action: None,
            steps: None,
        },
        children: Vec::new(),
        submit_label: None,
        done: None,
    }
}

/// Whether the board shows the card `id` in the served `panel`.
fn shows(panel: &Value, board: &TreeBoard<'_>, id: &str) -> bool {
    panel["data"][board.source]["items"]
        .as_array()
        .into_iter()
        .flatten()
        .any(|item| item["id"].as_str() == Some(id))
}

/// A refusal that carries the page as it renders now.
async fn refused<H: Sync>(
    request: &MoveRequest<'_, H>,
    code: &'static str,
    log: &str,
) -> RouteError {
    with_panel(
        route_error(code, log),
        refresh(request.scope, request.value).await,
    )
}

fn with_panel(error: RouteError, panel: Option<Value>) -> RouteError {
    let mut extra = Map::new();
    extra.insert("panel".to_owned(), panel.unwrap_or(Value::Null));
    error.with_extra(extra)
}

/// Runs a board move and answers like a form submit: 200 with the refreshed page, or a refusal.
pub(crate) async fn run_move<H: Sync>(
    request: &MoveRequest<'_, H>,
    trail: &mut SubmitTrail,
) -> Result<Response<Bytes>, RouteError> {
    let MoveRequest {
        scope,
        value,
        checked,
        body,
        board,
        ..
    } = request;
    let movement = object(body, "move");
    let (id, to) = (text(movement, "record"), text(movement, "to"));
    if board.moves.is_empty() {
        return Err(route_error("not_found", "the board has no moves"));
    }
    if !object(body, "values").is_empty() {
        return Err(route_error("bad_request", "a board move sends no values"));
    }
    let Some(expected) = body.get("expectedVersion").and_then(Value::as_u64) else {
        return Err(route_error(
            "bad_request",
            "expectedVersion (a number) is required to move",
        ));
    };
    let collection = request
        .panel
        .tree
        .queries
        .get(board.source)
        .map(|query| query.collection.clone())
        .ok_or_else(|| route_error("not_found", "the board reads no query"))?;
    trail.record = Some((collection.clone(), id.to_owned(), None));

    // The render gate first: the user must see this card on this board now.
    let rendered = refresh(scope, value)
        .await
        .ok_or_else(|| route_error("not_found", "the page does not render for this user"))?;
    if !shows(&rendered, board, id) {
        return Err(with_panel(
            route_error(
                "not_found",
                "the board does not show this record to this user",
            ),
            Some(rendered),
        ));
    }

    let store = checked
        .store
        .as_ref()
        .ok_or_else(|| route_error("unavailable", "storage is not configured"))?;
    let access = checked
        .page_access(&collection)
        .map_err(|_| route_error("not_found", "the collection has no access class"))?;
    let form = board_form(board.id);
    let records = store
        .collection(&collection)
        .map_err(|e| storage_failure(&e, &form))?;
    let Some(stored) = records
        .get(id)
        .await
        .map_err(|e| storage_failure(&e, &form))?
    else {
        return Err(refused(request, "not_found", "the record does not exist").await);
    };

    let attempt = attempt_tag(text(body, "idempotencyKey"));
    let actor_id = &scope.context.actor.id;
    let mut record = stored.body.clone();
    record.insert(board.field.to_owned(), Value::String(to.to_owned()));
    // A transport retry of this attempt finds its own write.
    let replay = same_write(Some(&stored), Some(expected), actor_id, &record, &attempt);
    if !replay {
        if stored.version != expected {
            return Err(conflict(scope, value, Some(&stored), Some(expected)).await);
        }
        let current = stored.body.get(board.field).and_then(Value::as_str);
        let allowed = current.is_some_and(|current| {
            board
                .moves
                .iter()
                .any(|m| m.to == to && m.from.iter().any(|from| from == current))
        });
        if !allowed {
            let log = format!("no move from {current:?}");
            return Err(refused(request, "transition_not_allowed", &log).await);
        }
    }
    // The host decides on the stored anchor, never on one the browser or the runtime names.
    let Some(anchor) = anchor_of(&stored.body, &access.anchor) else {
        return Err(refused(request, "not_found", "the record has no anchor").await);
    };
    let feature = request.panel.feature.as_str();
    let decision = authorize_access(
        scope,
        feature,
        &collection,
        access,
        "transition",
        Some(anchor),
        Some(id),
    )
    .await;
    if let Err(why) = decision {
        if why.reason == "record_unauthorized" {
            return Err(refused(request, "forbidden", "access class refused transition").await);
        }
        return Err(route_error(
            "unavailable",
            format!("access class: {}", why.reason),
        ));
    }

    let mut version = stored.version;
    if !replay {
        let data = Value::Object(record.clone());
        records
            .validate(&data)
            .await
            .map_err(|e| storage_failure(&e, &form))?;
        match records
            .save(id, &data, Some(expected), Some(&attempt))
            .await
        {
            Ok(written) => version = written.version,
            Err(error) if error.code == StorageErrorCode::Conflict => {
                let now = error.current.as_deref();
                if !same_write(now, Some(expected), actor_id, &record, &attempt) {
                    return Err(conflict(scope, value, now, Some(expected)).await);
                }
                version = now.map_or(version, |now| now.version);
            }
            Err(error) => return Err(storage_failure(&error, &form)),
        }
    }
    trail.record = Some((collection.clone(), id.to_owned(), Some(version)));
    tracing::info!(
        trace_id = request.trace_id,
        feature,
        page = %request.panel.panel_id,
        board = board.id,
        collection,
        version,
        replayed = replay,
        "eachform.page_submit.card_moved"
    );
    let outcome = if replay { "replayed" } else { "written" };
    audit_submit(request.inner, trail, request.trace_id, outcome, None).await;
    submit_response(refresh(scope, value).await.as_ref())
}
