//! `features.addNote`, the Console's one action (D5): one of the organization's own features
//! adds an internal note to a feature of one of the organization's applications, from a panel's
//! button, a form's `thenAction` or a page form's action step.
//!
//! - **Who**: the members who change things in the Console, owners, engineers and publishers
//!   ([`access::WRITERS`], the roles that write the organization's feature records too, and the
//!   catalog's roles for the action). Viewers look around without changing anything, so they
//!   are refused. A CLI token never reaches here: the SDK's routes are the browser's.
//! - **What**: the application and the feature are looked up from the member's organization
//!   only; anything else (another organization's, a Studio fixture, no such feature) is refused
//!   the same way, so the answer says nothing about what exists elsewhere.
//! - **How**: one Console database transaction keyed on the call's idempotency key. The SDK runs
//!   a key at most once, and keeps its outcome in feature storage; should it lose track of a
//!   committed run (an `unknown` outcome), the same key still finds the note it made instead of
//!   adding a second. Every call, refused ones included, is in the audit log
//!   (`action_audit.rs`).

use eachform_server::{ActionCall, ActionHandler, Authorization, BoxFuture, HostError};
use laravel::db;
use laravel::model::create;
use serde_json::{Value, json};

use crate::actions::drafts;
use crate::eachform::context::role_name;
use crate::eachform::{ConsoleSession, access};
use crate::models::{Ability, Feature, FeatureNote, HostApplication};

/// The action's name in the contract.
pub const ACTION: &str = "features.addNote";

/// How long `authorize` and `run` may each take.
pub const TIMEOUT_MS: u64 = 5_000;

/// The Console's handler of [`ACTION`].
#[derive(Debug, Clone, Copy)]
pub struct AddNote;

fn host_error(error: &laravel::Error) -> HostError {
    error.to_string().into()
}

fn text<'a>(input: &'a Value, key: &str) -> &'a str {
    input[key].as_str().unwrap_or_default()
}

/// The feature `input` names, if it is a Console feature of one of the session's
/// organization's applications.
async fn feature(session: &ConsoleSession, input: &Value) -> laravel::Result<Option<Feature>> {
    let Some(application) = HostApplication::query()
        .filter(
            HostApplication::organization_id.eq(session.organization.id) & HostApplication::slug.eq(text(input, "app")),
        )
        .first()
        .await?
    else {
        return Ok(None);
    };
    drafts::find_console_feature(&application, text(input, "feature")).await
}

/// Whether the member's role may add notes.
pub fn may_add(session: &ConsoleSession) -> bool {
    session.member.can(Ability::View) && access::WRITERS.contains(&role_name(session.member.role))
}

impl ActionHandler<ConsoleSession> for AddNote {
    fn authorize<'a>(
        &'a self,
        call: &'a ActionCall<'a, ConsoleSession>,
    ) -> BoxFuture<'a, Result<Authorization, HostError>> {
        Box::pin(async move {
            let session = call.host;
            if call.context.tenant_id != session.organization.id.to_string() || !may_add(session) {
                return Ok(Authorization::Deny);
            }
            let found = feature(session, call.input).await.map_err(|error| host_error(&error))?;
            Ok(Authorization::from(found.is_some()))
        })
    }

    fn run<'a>(&'a self, call: &'a ActionCall<'a, ConsoleSession>) -> BoxFuture<'a, Result<Value, HostError>> {
        Box::pin(async move { add(call).await.map_err(|error| host_error(&error)) })
    }
}

async fn add(call: &ActionCall<'_, ConsoleSession>) -> laravel::Result<Value> {
    let session = call.host;
    let organization_id = session.organization.id;
    let key = call.idempotency_key.to_owned();
    let body = text(call.input, "note").to_owned();
    let trace_id = call.trace_id.to_owned();
    let note = db::transaction(async |_| {
        let made = FeatureNote::query()
            .filter(FeatureNote::organization_id.eq(organization_id) & FeatureNote::idempotency_key.eq(key.as_str()))
            .first()
            .await?;
        if let Some(note) = made {
            return Ok(note);
        }
        let feature = feature(session, call.input)
            .await?
            .ok_or_else(|| laravel::Error::msg("the feature is gone"))?;
        create!(FeatureNote {
            organization_id,
            feature_id: feature.id,
            author_id: session.member.user_id,
            body: body.clone(),
            idempotency_key: key.clone(),
            trace_id: trace_id.clone(),
        })
        .await
    })
    .await?;
    Ok(json!({ "id": note.id.to_string() }))
}

/// One note as the feature page shows it.
#[derive(Debug, Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NoteView {
    pub id: String,
    pub body: String,
    pub author: Option<String>,
    pub created_at: laravel::time::Timestamp,
}

/// Notes shown on a feature's page at most.
pub const NOTES_SHOWN: u64 = 20;

/// The newest notes of `feature` in the member's organization, with their authors' names.
pub async fn of_feature(organization_id: laravel::str::Uuid, feature: &Feature) -> laravel::Result<Vec<NoteView>> {
    let notes = FeatureNote::query()
        .filter(FeatureNote::organization_id.eq(organization_id) & FeatureNote::feature_id.eq(feature.id))
        .order_by(FeatureNote::created_at.desc())
        .order_by(FeatureNote::id.desc())
        .limit(NOTES_SHOWN)
        .get()
        .await?;
    let authors: Vec<i64> = notes.iter().map(|note| note.author_id).collect();
    let users = crate::models::User::query()
        .filter(crate::models::User::id.is_in(authors))
        .get()
        .await?;
    Ok(notes
        .into_iter()
        .map(|note| NoteView {
            author: users
                .iter()
                .find(|user| user.id == note.author_id)
                .map(|user| user.name.clone()),
            id: note.id.to_string(),
            body: note.body,
            created_at: note.created_at,
        })
        .collect())
}
