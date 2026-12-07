//! `POST authoring/conversations/{id}/preview` (E4, ADR-0030), as the TS relay's
//! `studio-preview-relay.ts`: one page (or region layout) of the admin's draft with live data,
//! read only. The relay asks the control plane whether the environment's publish policy allows
//! live previews (anything but `live-read-only` is a refusal: the browser keeps sample data),
//! reads the conversation on a fresh session, has the engine lower its draft (or takes the
//! running turn's latest provisional preview), and hands the page to this server's own preview
//! (`preview.rs`). Only reads go to the control plane, and the engine is sent the conversation
//! only: the live data goes back to this browser and nowhere else, and is never logged.

use std::sync::Arc;

use bytes::Bytes;
use serde_json::{Map, Value, json};

use super::bodies::{PreviewBody, read_preview_body};
use super::checks::read_preview_data;
use super::control_plane::Call;
use super::conversation::read_conversation;
use super::preview::{PreviewInput, PreviewOutcome, PreviewPage, PreviewSource};
use super::reply::{Failure, Reply, bad_request, not_found, respond, unavailable};
use super::streams::Owner;
use super::{StudioRelay, session};

type Object = Map<String, Value>;

fn refusal_text(code: &str) -> &'static str {
    match code {
        "preview_not_live" => "This organization previews drafts with sample data.",
        "invalid_tree" => "This draft page can\u{2019}t be previewed with your data.",
        "resource_not_authorable" => {
            "This draft reads something Studio can\u{2019}t preview with your data. Sample data still works."
        }
        "resource_not_allowed" => "This draft reads something this page can\u{2019}t show.",
        _ => "This draft keeps records this page can\u{2019}t show.",
    }
}

fn refuse(code: &str) -> Reply {
    respond(409, &json!({ "code": code, "message": refusal_text(code) }))
}

fn member<'a>(value: Option<&'a Value>, key: &str) -> Option<&'a Value> {
    value?.as_object()?.get(key)
}

/// The surface a saved plan puts page `id` on, if a plan of the conversation has it.
fn surface_of(conversation: &Value, id: &str) -> Option<String> {
    let plans = [
        member(conversation.get("draft"), "plan"),
        member(conversation.get("base"), "plan"),
    ];
    plans.into_iter().find_map(|plan| {
        member(member(member(plan, "pages"), id), "surface")
            .and_then(Value::as_str)
            .map(str::to_owned)
    })
}

/// The installed revision's storage, when the conversation refines what is installed now.
fn installed_storage(view: &Value) -> Option<Value> {
    if member(Some(view), "conversation").and_then(|c| c.get("current")) != Some(&Value::Bool(true))
    {
        return None;
    }
    let storage = member(
        member(member(Some(view), "installed"), "preview"),
        "storage",
    )?;
    let valid = storage.get("protocol") == Some(&json!(1))
        && storage.get("collections").is_some_and(Value::is_object);
    valid.then(|| storage.clone())
}

fn feature_of(conversation: &Value) -> String {
    conversation
        .get("feature")
        .and_then(Value::as_str)
        .unwrap_or_default()
        .to_owned()
}

/// The draft page the body names by slug.
fn draft_page(conversation: &Value, preview: &Object, slug: &str) -> Option<PreviewPage> {
    let found = preview
        .get("pages")
        .and_then(Value::as_array)?
        .iter()
        .find(|page| page.get("slug").and_then(Value::as_str) == Some(slug))?
        .as_object()?;
    let id = found.get("id")?.as_str()?;
    let title = found.get("title")?.as_str()?;
    let audience = found
        .get("audience")
        .and_then(Value::as_array)
        .and_then(|roles| {
            roles
                .iter()
                .map(|role| role.as_str().map(str::to_owned))
                .collect::<Option<Vec<String>>>()
        });
    // A panel the draft puts in a host slot previews in that slot.
    let surface = match found.get("slot").and_then(Value::as_str) {
        Some(slot) => Some(slot.to_owned()),
        None => surface_of(conversation, id),
    };
    Some(PreviewPage {
        feature: feature_of(conversation),
        id: id.to_owned(),
        slug: slug.to_owned(),
        title: title.to_owned(),
        surface,
        audience,
        tree: found.get("tree").cloned().unwrap_or(Value::Null),
        region: false,
    })
}

/// The draft's layout of `region` (the engine's preview lists one per reshaped region).
fn draft_region(conversation: &Value, preview: &Object, region: &str) -> Option<PreviewPage> {
    let found = preview
        .get("regions")
        .and_then(Value::as_array)?
        .iter()
        .find(|entry| entry.get("region").and_then(Value::as_str) == Some(region))?
        .as_object()?;
    Some(PreviewPage {
        feature: feature_of(conversation),
        id: found.get("id")?.as_str()?.to_owned(),
        slug: String::new(),
        title: String::new(),
        surface: Some(region.to_owned()),
        audience: None,
        tree: found.get("tree").cloned().unwrap_or(Value::Null),
        region: true,
    })
}

async fn get(relay: &StudioRelay, path: &str, token: &str) -> Option<super::control_plane::Answer> {
    match relay
        .control_plane
        .send(relay.clock.as_ref(), Call::get(path, token))
        .await
    {
        Ok(answer) => Some(answer),
        Err(detail) => {
            tracing::warn!(detail, "eachform.studio.control_plane_unreachable");
            None
        }
    }
}

/// One live preview request through the relay (see the module).
pub(crate) async fn preview_page(
    relay: &Arc<StudioRelay>,
    request: &http::Request<Bytes>,
    id: &str,
    source: &dyn PreviewSource,
) -> Reply {
    let Some(body) = read_preview_body(request.headers(), request.body()) else {
        return bad_request();
    };
    let Some(engine) = relay.engine.as_ref().filter(|_| relay.preview) else {
        return not_found();
    };
    // The saved draft is for anyone who may draft or publish; a running turn's changes are only
    // ever its own author's, a drafter's.
    let need = match body.working {
        None => session::Need::Reader,
        Some(_) => session::Need::Drafter,
    };
    // Sessions are single-use: one for the policy, a fresh one for the conversation.
    let first = match session::open(relay, request, need).await {
        Ok(session) => session,
        Err(failure) => return failure.reply(),
    };
    let context = first.context;
    let Some(capabilities) = get(relay, "capabilities", &first.token).await else {
        return unavailable();
    };
    if !capabilities.ok() {
        return unavailable();
    }
    if capabilities.object().as_ref().and_then(read_preview_data) != Some("live-read-only") {
        return refuse("preview_not_live");
    }
    let second = match session::open(relay, request, need).await {
        Ok(session) => session,
        Err(failure) => return failure.reply(),
    };
    if second.context.tenant_id != context.tenant_id || second.context.actor.id != context.actor.id
    {
        return Failure::code(409, "studio_context_changed").reply();
    }
    let Some(answered) = get(relay, &format!("conversations/{id}"), &second.token).await else {
        return unavailable();
    };
    if !answered.ok() {
        return if answered.status == 404 {
            not_found()
        } else {
            unavailable()
        };
    }
    let Some(conversation) = read_conversation(answered.object().as_ref(), &context, Some(id))
    else {
        return unavailable();
    };
    let view = match engine
        .view(relay.clock.as_ref(), relay.ids.as_ref(), &conversation)
        .await
    {
        Ok(view) => view,
        Err(detail) => {
            tracing::warn!(detail, "eachform.studio.engine_failed");
            return unavailable();
        }
    };
    let preview = match &body.working {
        None => member(view.get("draft"), "preview").cloned(),
        Some(turn_id) => {
            let owner = Owner {
                tenant: context.tenant_id.clone(),
                actor: context.actor.id.clone(),
                conversation: id.to_owned(),
            };
            relay.streams.latest_preview(turn_id, &owner)
        }
    };
    let Some(Value::Object(preview)) = preview else {
        return not_found();
    };
    if preview.get("feature") != conversation.get("feature") {
        return unavailable();
    }
    let page = match &body {
        PreviewBody {
            region: Some(region),
            ..
        } => draft_region(&conversation, &preview, region),
        PreviewBody { slug, .. } => {
            draft_page(&conversation, &preview, slug.as_deref().unwrap_or(""))
        }
    };
    let Some(page) = page else {
        return not_found();
    };
    let input = PreviewInput {
        request,
        author: &context,
        page,
        page_context: &body.page_context,
        installed: installed_storage(&view),
    };
    match source.preview(input).await {
        PreviewOutcome::Page(page) => respond(200, &json!({ "page": page })),
        PreviewOutcome::Region(region) => respond(200, &json!({ "region": region })),
        PreviewOutcome::NotFound => not_found(),
        PreviewOutcome::Refused(code) => refuse(code),
        PreviewOutcome::ContextChanged => Failure::code(409, "studio_context_changed").reply(),
        PreviewOutcome::Unavailable => unavailable(),
    }
}
