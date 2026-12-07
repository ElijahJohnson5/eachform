//! The same-origin page submit route (`POST {base}/page-submit`, the TS SDK's
//! `page-submit.ts`): a form on a feature page creates or updates a record of the page
//! feature's collections, through the surface's access classes (ADR-0016).
//!
//! Flow: the slot route's protections → the surface and its context schema → the page admitted
//! for this actor (a signed `resolve-page`, audience, the surface's `open` rule) and matching
//! the named feature and page → every host-side panel check with the surface's access classes →
//! the form → the page must render for this user now → the values → a create (the anchor from
//! the record; the class's `create` rule; an id derived from the attempt, so a retry finds its
//! own record) or an update (the stored record's anchor; the class's `update` rule; the stored
//! body merged with the values, cleared fields removed) → a compare-and-set write → 200 with the
//! refreshed panel.
//!
//! A board move goes to `page_move.rs`, a form with `steps` (an action sequence) to
//! `sequence/`. Other page forms never trigger host actions.

use base64::Engine;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use bytes::Bytes;
use eachform_protocol::{Document, UiNode};
use http::Response;
use serde_json::{Map, Value};
use sha2::{Digest, Sha256};

use crate::browser::{RouteError, authenticate, read_browser_post, route_error};
use crate::context::ResolveContext;
use crate::page_move::{MoveRequest, run_move};
use crate::pages::{admit_page, look_up_surface};
use crate::panel_boards::find_board;
use crate::panel_checks::{PageAccess, anchor_of, authorize_access};
use crate::panels::{Scope, typed_panel};
use crate::sequence::{SequenceContext, prepare_sequence, run_sequence};
use crate::server::Inner;
use crate::storage::{CollectionStore, StorageErrorCode};
use crate::submit::{
    SUBMIT_BODY_BYTES, checked_panel, conflict, object, parse_body, refresh, submit_response, text,
};
use crate::submit_audit::{SubmitTrail, audit_submit, refuse};
use crate::submit_values::{
    RuleScope, attempt_tag, check_submission, find_form, same_write, storage_failure,
};

struct Write<'a, 'b, H> {
    scope: &'a Scope<'a, H>,
    value: &'a Value,
    form: &'a UiNode,
    feature: &'a str,
    idempotency_key: &'b str,
}

impl<H: Sync> Write<'_, '_, H> {
    async fn authorize(
        &self,
        collection: &str,
        access: &PageAccess<'_, H>,
        operation: &str,
        anchor: &str,
        record_id: Option<&str>,
    ) -> Result<(), RouteError> {
        authorize_access(
            self.scope,
            self.feature,
            collection,
            access,
            operation,
            Some(anchor),
            record_id,
        )
        .await
        .map_err(|why| {
            if why.reason == "record_unauthorized" {
                route_error("forbidden", format!("access class refused {operation}"))
            } else {
                route_error("unavailable", format!("access class: {}", why.reason))
            }
        })
    }

    /// The id of a created record: derived from the attempt, so a retry finds its own write.
    fn created_id(&self, collection: &str) -> String {
        let context = self.scope.context;
        let seed = [
            "eachform.page.create",
            &context.tenant_id,
            self.feature,
            collection,
            &context.actor.id,
            self.idempotency_key,
        ]
        .join("\n");
        let mut id = URL_SAFE_NO_PAD.encode(Sha256::digest(seed.as_bytes()));
        id.truncate(32);
        id
    }

    async fn save(
        &self,
        records: &CollectionStore<'_>,
        id: &str,
        record: &Map<String, Value>,
        expected: Option<u64>,
    ) -> Result<(Option<u64>, bool), RouteError> {
        let attempt = attempt_tag(self.idempotency_key);
        let body = Value::Object(record.clone());
        match records.save(id, &body, expected, Some(&attempt)).await {
            Ok(written) => Ok((Some(written.version), false)),
            Err(error) if error.code == StorageErrorCode::Conflict => {
                let current = error.current.as_deref();
                let actor = &self.scope.context.actor.id;
                if !same_write(current, expected, actor, record, &attempt) {
                    return Err(conflict(self.scope, self.value, current, expected).await);
                }
                Ok((current.map(|c| c.version), true))
            }
            Err(error) => Err(storage_failure(&error, self.form)),
        }
    }
}

async fn page_submit<H: Send + Sync>(
    inner: &Inner<H>,
    request: &http::Request<Bytes>,
    resolver: &dyn ResolveContext<H>,
    trace_id: &str,
    trail: &mut SubmitTrail,
) -> Result<Response<Bytes>, RouteError> {
    let bytes = read_browser_post(inner, request, SUBMIT_BODY_BYTES)?;
    let body = parse_body(bytes, Document::PageSubmitRequest)?;
    let resolved = authenticate(resolver, request).await?;
    let key = text(&body, "idempotencyKey");
    trail.context = Some(resolved.context.clone());
    trail.idempotency_key = Some(key.to_owned());
    let (surface_name, slug) = (text(&body, "surface"), text(&body, "slug"));
    if inner.registry.page_surface(surface_name).is_some() {
        trail.slot = Some(surface_name.to_owned());
        trail.page = Some(slug.to_owned());
    }
    let page_context = object(&body, "pageContext");
    let surface = look_up_surface(inner, surface_name, page_context)?;
    let page = admit_page(inner, &resolved, surface, slug, page_context, trace_id).await?;
    let value = page
        .as_ref()
        .map(|page| &page["panel"])
        .filter(|panel| panel["feature"] == body["feature"] && panel["panelId"] == body["pageId"])
        .ok_or_else(|| route_error("not_found", "no such page for this actor"))?;
    let panel = typed_panel(value).map_err(|why| route_error("unavailable", why.subject))?;
    trail.feature = Some(panel.feature.clone());
    trail.panel_id = Some(panel.panel_id.clone());
    let scope = Scope::page(inner, surface, &resolved, trace_id);
    let checked = checked_panel(&scope, &panel, value)?;
    let form_id = text(&body, "formId");
    // A board move (ADR-0038): the board by id, never a form.
    if body.contains_key("move") {
        let board = find_board(&panel.tree, form_id)
            .ok_or_else(|| route_error("not_found", "no such board on the page"))?;
        trail.trigger = Some(("board", board.id.to_owned()));
        let request = MoveRequest {
            inner,
            scope: &scope,
            value,
            panel: &panel,
            checked: &checked,
            body: &body,
            board,
            trace_id,
        };
        return run_move(&request, trail).await;
    }
    let form = find_form(&panel.tree.root, form_id)
        .ok_or_else(|| route_error("not_found", "no such form on the page"))?;
    trail.trigger = Some(("form", form_id.to_owned()));
    if let UiNode::Form { submit, .. } = form {
        if submit.then_action.is_some() {
            return Err(route_error(
                "not_found",
                "page forms cannot trigger actions",
            ));
        }
        if let Some(steps) = &submit.steps {
            let context = SequenceContext {
                inner,
                scope: &scope,
                value,
                panel: &panel,
                checked: &checked,
                body: &body,
                form,
                form_id,
                trace_id,
                values: Map::new(),
                data: Map::new(),
                execution: String::new(),
            };
            let request = prepare_sequence(context, steps).await?;
            return run_sequence(&request, trail).await;
        }
    }

    let rendered = refresh(&scope, value)
        .await
        .ok_or_else(|| route_error("not_found", "the page does not render for this user"))?;
    let checked_values = check_submission(
        form,
        object(&body, "values"),
        rendered["data"].as_object().unwrap_or(object(&body, "")),
        &RuleScope {
            slot: page_context,
            now: rendered.get("now"),
        },
    )?;
    let resolved_form = panel.forms.get(form_id);
    let store = checked
        .store
        .as_ref()
        .ok_or_else(|| route_error("unavailable", "storage is not configured"))?;
    let write = Write {
        scope: &scope,
        value,
        form,
        feature: &panel.feature,
        idempotency_key: key,
    };
    let expected = body.get("expectedVersion");
    let (collection, id, written) =
        if let Some(create) = resolved_form.and_then(|f| f.create_record.as_ref()) {
            if expected.is_some() {
                return Err(route_error(
                    "bad_request",
                    "expectedVersion on a form that creates a record",
                ));
            }
            let collection = create.collection.clone();
            let access = checked
                .page_access(&collection)
                .map_err(|_| route_error("not_found", "the collection has no access class"))?;
            let mut record = checked_values.values.clone();
            for (field, value) in &create.set {
                record.insert(field.clone(), value.clone());
            }
            let Some(anchor) = anchor_of(&record, &access.anchor).map(str::to_owned) else {
                return Err(route_error("not_found", "the create has no anchor"));
            };
            let records = store
                .collection(&collection)
                .map_err(|e| storage_failure(&e, form))?;
            records
                .validate(&Value::Object(record.clone()))
                .await
                .map_err(|e| storage_failure(&e, form))?;
            write
                .authorize(&collection, access, "create", &anchor, None)
                .await?;
            let id = write.created_id(&collection);
            trail.record = Some((collection.clone(), id.clone(), None));
            let written = write.save(&records, &id, &record, None).await?;
            (collection, id, written)
        } else if let Some(target) = resolved_form.and_then(|f| f.save_record.as_ref()) {
            let (collection, id) = (target.collection.clone(), target.id.clone());
            trail.record = Some((collection.clone(), id.clone(), None));
            let Some(expected) = expected.and_then(Value::as_u64) else {
                return Err(route_error(
                    "bad_request",
                    "expectedVersion (a number) is required to update",
                ));
            };
            let access = checked
                .page_access(&collection)
                .map_err(|_| route_error("not_found", "the collection has no access class"))?;
            let records = store
                .collection(&collection)
                .map_err(|e| storage_failure(&e, form))?;
            let stored = records
                .get(&id)
                .await
                .map_err(|e| storage_failure(&e, form))?
                .ok_or_else(|| route_error("not_found", "the record does not exist"))?;
            let Some(anchor) = anchor_of(&stored.body, &access.anchor).map(str::to_owned) else {
                return Err(route_error("not_found", "the record has no anchor"));
            };
            write
                .authorize(&collection, access, "update", &anchor, Some(&id))
                .await?;
            let mut record = stored.body.clone();
            for (field, value) in &checked_values.values {
                record.insert(field.clone(), value.clone());
            }
            for name in &checked_values.cleared {
                record.remove(name);
            }
            records
                .validate(&Value::Object(record.clone()))
                .await
                .map_err(|e| storage_failure(&e, form))?;
            let written = write.save(&records, &id, &record, Some(expected)).await?;
            (collection, id, written)
        } else {
            return Err(route_error("not_found", "the form writes no record"));
        };
    let (version, replayed) = written;
    tracing::info!(trace_id, feature = %panel.feature, page = %panel.panel_id, form = form_id, collection, version, replayed, "eachform.page_submit.record_written");
    trail.record = Some((collection, id, version));
    let outcome = if replayed { "replayed" } else { "written" };
    audit_submit(inner, trail, trace_id, outcome, None).await;
    submit_response(refresh(&scope, value).await.as_ref())
}

/// The page submit route handler. Never fails: refusals are `application/problem+json`.
pub(crate) async fn handle_page_submit_request<H: Send + Sync>(
    inner: &Inner<H>,
    request: &http::Request<Bytes>,
    resolver: &dyn ResolveContext<H>,
) -> Response<Bytes> {
    let trace_id = inner.ids.trace_id();
    let mut trail = SubmitTrail::default();
    match page_submit(inner, request, resolver, &trace_id, &mut trail).await {
        Ok(response) => response,
        Err(error) => {
            refuse(
                inner,
                &trail,
                &trace_id,
                &error,
                "eachform.page_submit.request_failed",
            )
            .await
        }
    }
}
