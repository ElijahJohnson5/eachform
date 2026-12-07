//! `GET /orgs/{org}/custom/{*path}?eachform-preview=<conversation>`: a Studio draft's page at
//! the Console's own feature-page route (E4, DF-8b), for a page the draft has that is not
//! installed yet. Only for members who may draft or publish (owners, engineers, publishers:
//! a publisher reviews what an engineer saved, DF-8d) while Studio is on; everyone else gets the
//! same 404 as any page that is not there. The page is drawn in the
//! browser from the relay (`StudioDraftPage`), which checks the author again on every request:
//! nothing here reads the draft, and nothing a form on it does is saved.

use laravel::inertia;
use laravel::prelude::*;
use serde::Serialize;
use serde_json::{Map, Value};

use crate::actions::access::Member;
use crate::eachform::studio;
use crate::http::handlers::console_nav;
use crate::http::web::{self, OrgContext};
use crate::models::Organization;

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DraftProps {
    pub org: OrgContext,
    pub conversation: String,
    /// The page's own slug (the last segment of its path).
    pub slug: String,
    pub path: Vec<String>,
    pub page_context: Map<String, Value>,
}

/// A conversation id: a UUID in its canonical, lower-case text form.
fn is_conversation(id: &str) -> bool {
    id.len() == 36
        && id.char_indices().all(|(at, c)| match at {
            8 | 13 | 18 | 23 => c == '-',
            _ => c.is_ascii_digit() || ('a'..='f').contains(&c),
        })
}

pub async fn show(
    member: &Member,
    organization: &Organization,
    path: &str,
    page_context: Map<String, Value>,
    conversation: &str,
) -> laravel::Result<Response> {
    let reads_drafts = studio::can_author(member.role) || studio::can_publish(member.role);
    if !studio::is_on() || !reads_drafts || !is_conversation(conversation) {
        return Err(laravel::abort(404));
    }
    let path: Vec<String> = path.split('/').filter(|s| !s.is_empty()).map(str::to_owned).collect();
    let Some(slug) = path.last().cloned() else {
        return Err(laravel::abort(404));
    };
    console_nav::share(member).await?;
    Ok(inertia::render(
        "custom/Draft",
        DraftProps {
            org: web::context(member, organization),
            conversation: conversation.to_owned(),
            slug,
            path,
            page_context,
        },
    )
    .into_response())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_a_canonical_uuid_names_a_conversation() {
        assert!(is_conversation("01980000-0000-7000-8000-0000000000e2"));
        assert!(!is_conversation("01980000-0000-7000-8000-0000000000E2"));
        assert!(!is_conversation("01980000000070008000000000000000e2xx"));
        assert!(!is_conversation("../../etc"));
    }
}
