//! Resolving a host menu for a server-rendered layout (ADR-0041, the TS SDK's
//! `navigation-resolve.ts` and the protocol's `arrangeMenu`).
//!
//! The links are the host's own: its entries the actor would see (roles), then the feature
//! pages the actor may see (`list_navigation`). One installed feature per tenant may arrange
//! them with a profile (order, rename, group, hide; never a reserved entry): one signed
//! `resolve-slot` call under the menu's timeout, the profile checked against the menu. Hiding
//! is presentation, never access control. Anything but one clean profile is the usual menu.

use serde::Serialize;
use serde_json::{Map, Value, json};

use crate::context::Resolved;
use crate::effects::join;
use crate::handler::resolve_slot;
use crate::options::NavEntry;
use crate::pages::list_navigation;
use crate::registry::{RegisteredMenu, RegisteredSlot};
use crate::server::Inner;

/// Why a menu is the host's usual one.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum MenuDefaultReason {
    NoProfile,
    Conflict,
    Withheld,
    Unavailable,
    SignedOut,
}

/// One link of an arranged menu.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct ArrangedLink {
    /// `entry:<id>` or `page:<slug>`.
    pub key: String,
    pub label: String,
    pub href: String,
    pub reserved: bool,
    /// The host's label, when the profile renamed the link.
    #[serde(rename = "ownLabel", skip_serializing_if = "Option::is_none")]
    pub own_label: Option<String>,
}

/// One item of an arranged menu: a link or a group of links.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(tag = "kind", rename_all = "lowercase")]
pub enum ArrangedItem {
    Link {
        link: ArrangedLink,
    },
    Group {
        label: String,
        links: Vec<ArrangedLink>,
    },
}

/// The result of [`crate::EachformServer::resolve_navigation`]: plain JSON for the layout.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct NavigationMenu {
    pub menu: String,
    /// `default` or `customized`.
    pub status: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reason: Option<MenuDefaultReason>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub feature: Option<String>,
    #[serde(rename = "diagnosticId", skip_serializing_if = "Option::is_none")]
    pub diagnostic_id: Option<String>,
    pub items: Vec<ArrangedItem>,
    /// With `preview`: what the arrangement started from (definition, links, profile).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub preview: Option<Value>,
}

#[derive(Debug, Clone)]
struct Candidate {
    key: String,
    label: String,
    href: String,
}

impl Candidate {
    fn json(&self) -> Value {
        json!({"key": self.key, "label": self.label, "href": self.href})
    }
}

/// `entry:<id>` or `page:<slug>` of a menu reference or link.
fn ref_key(reference: &Value) -> Option<String> {
    if let Some(entry) = reference["entry"].as_str() {
        return Some(format!("entry:{entry}"));
    }
    reference["page"]
        .as_str()
        .map(|page| format!("page:{page}"))
}

/// The links of a profile, then its hidden references.
fn profile_names(profile: &Value) -> Vec<&Value> {
    let links = profile["items"]
        .as_array()
        .into_iter()
        .flatten()
        .flat_map(|item| match item["items"].as_array() {
            Some(members) if item.get("group").is_some() => members.iter().collect::<Vec<_>>(),
            _ => vec![item],
        });
    links
        .chain(profile["hidden"].as_array().into_iter().flatten())
        .collect()
}

fn arrange_menu(
    definition: &[NavEntry],
    entries: &[Candidate],
    pages: &[Candidate],
    profile: Option<&Value>,
) -> Vec<ArrangedItem> {
    let reserved = |id: &str| definition.iter().any(|e| e.id == id && e.reserved);
    let first_customizable = definition
        .iter()
        .position(|e| !e.reserved)
        .unwrap_or(definition.len());
    let leading: Vec<&str> = definition[..first_customizable]
        .iter()
        .map(|e| e.id.as_str())
        .collect();
    let visible = |key: &str| {
        entries
            .iter()
            .chain(pages)
            .rev()
            .find(|c| c.key == key)
            .cloned()
    };
    let is_reserved_key = |key: &str| key.strip_prefix("entry:").is_some_and(reserved);
    let link = |key: &str, label: Option<&str>| -> Option<ArrangedLink> {
        let candidate = visible(key)?;
        let reserved = is_reserved_key(key);
        match label {
            Some(label) if !reserved && label != candidate.label => Some(ArrangedLink {
                key: candidate.key,
                label: label.to_owned(),
                href: candidate.href,
                reserved,
                own_label: Some(candidate.label),
            }),
            _ => Some(ArrangedLink {
                key: candidate.key,
                label: candidate.label,
                href: candidate.href,
                reserved,
                own_label: None,
            }),
        }
    };
    let host = |id: &str| {
        link(&format!("entry:{id}"), None)
            .map(|link| ArrangedItem::Link { link })
            .into_iter()
    };
    let named: Vec<String> = profile
        .map(profile_names)
        .unwrap_or_default()
        .into_iter()
        .filter_map(ref_key)
        .filter(|key| !is_reserved_key(key))
        .collect();
    let is_named = |key: &str| named.iter().any(|n| n == key);
    let mut out: Vec<ArrangedItem> = definition
        .iter()
        .filter(|e| leading.contains(&e.id.as_str()))
        .flat_map(|e| host(&e.id))
        .collect();
    for item in profile
        .and_then(|p| p["items"].as_array())
        .into_iter()
        .flatten()
    {
        if let (Some(group), Some(members)) = (item["group"].as_str(), item["items"].as_array()) {
            let links: Vec<ArrangedLink> = members
                .iter()
                .filter_map(|member| {
                    let key = ref_key(member)?;
                    is_named(&key)
                        .then(|| link(&key, member["label"].as_str()))
                        .flatten()
                })
                .collect();
            if !links.is_empty() {
                out.push(ArrangedItem::Group {
                    label: group.to_owned(),
                    links,
                });
            }
        } else if let Some(key) = ref_key(item)
            && is_named(&key)
            && let Some(found) = link(&key, item["label"].as_str())
        {
            out.push(ArrangedItem::Link { link: found });
        }
    }
    for entry in definition {
        if entry.reserved || is_named(&format!("entry:{}", entry.id)) {
            continue;
        }
        out.extend(host(&entry.id));
    }
    for page in pages {
        if !is_named(&page.key) {
            out.push(ArrangedItem::Link {
                link: ArrangedLink {
                    key: page.key.clone(),
                    label: page.label.clone(),
                    href: page.href.clone(),
                    reserved: false,
                    own_label: None,
                },
            });
        }
    }
    out.extend(
        definition
            .iter()
            .filter(|e| e.reserved && !leading.contains(&e.id.as_str()))
            .flat_map(|e| host(&e.id)),
    );
    out
}

/// What the profile names that the menu refuses (the TS `menuTreeProblems`).
fn menu_problems(profile: &Value, menu: &RegisteredMenu) -> Vec<String> {
    let mut problems = Vec::new();
    for name in profile_names(profile) {
        if let Some(entry) = name["entry"].as_str() {
            match menu.entries.iter().find(|e| e.id == entry) {
                None => problems.push(format!("the menu has no entry `{entry}`")),
                Some(e) if e.reserved => problems.push(format!("entry `{entry}` is reserved")),
                Some(_) => {}
            }
        } else if menu.pages.is_none() {
            problems.push("the menu lists no feature pages".to_owned());
        }
    }
    problems
}

enum Found {
    Profile { profile: Value, feature: String },
    Default(MenuDefaultReason, Option<String>),
}

async fn profile_for<H: Sync>(
    inner: &Inner<H>,
    slot: &RegisteredSlot<H>,
    menu: &RegisteredMenu,
    resolved: &Resolved<H>,
) -> Found {
    if inner
        .index
        .as_ref()
        .is_some_and(|index| index.proves_no_panel(&resolved.context.tenant_id, &slot.name))
    {
        return Found::Default(MenuDefaultReason::NoProfile, None);
    }
    let trace_id = inner.ids.trace_id();
    let resolution = match resolve_slot(
        inner,
        slot,
        &resolved.context,
        &Map::new(),
        &trace_id,
        Some(menu.timeout_ms),
    )
    .await
    {
        Ok(resolution) => resolution,
        Err(error) => {
            let diagnostic_id = inner.ids.diagnostic_id();
            tracing::warn!(trace_id, diagnostic_id, menu = %slot.name, detail = %error.log, "eachform.navigation.unavailable");
            return Found::Default(MenuDefaultReason::Unavailable, Some(diagnostic_id));
        }
    };
    let panels = resolution["panels"].as_array().cloned().unwrap_or_default();
    let Some(panel) = panels.first() else {
        return Found::Default(MenuDefaultReason::NoProfile, None);
    };
    let mut features: Vec<&str> = panels
        .iter()
        .filter_map(|p| p["feature"].as_str())
        .collect();
    features.sort_unstable();
    features.dedup();
    if features.len() > 1 || panels.len() > 1 {
        tracing::warn!(trace_id, menu = %slot.name, features = %features.join(" "), "eachform.navigation.conflict");
        return Found::Default(MenuDefaultReason::Conflict, None);
    }
    let feature = panel["feature"].as_str().unwrap_or_default().to_owned();
    let root = &panel["tree"]["root"];
    let is_menu = root["type"].as_str() == Some("menu");
    let reads_data = panel["tree"]["data"]
        .as_object()
        .is_some_and(|d| !d.is_empty());
    let problems = if reads_data {
        vec!["a menu profile reads no data".to_owned()]
    } else if is_menu {
        menu_problems(root, menu)
    } else {
        vec!["a menu takes only a menu profile".to_owned()]
    };
    if !is_menu || !problems.is_empty() {
        tracing::warn!(trace_id, menu = %slot.name, feature, detail = %problems.join("; "), "eachform.navigation.refused");
        return Found::Default(MenuDefaultReason::Withheld, None);
    }
    let mut profile = json!({ "items": root["items"] });
    if let (Some(hidden), Value::Object(members)) = (root.get("hidden"), &mut profile) {
        members.insert("hidden".to_owned(), hidden.clone());
    }
    tracing::info!(trace_id, menu = %slot.name, feature, "eachform.navigation.customized");
    Found::Profile { profile, feature }
}

pub(crate) async fn resolve_navigation<H: Sync>(
    inner: &Inner<H>,
    resolved: Option<&Resolved<H>>,
    menu: Option<&str>,
    preview: bool,
) -> Result<NavigationMenu, crate::error::ConfigError> {
    let menus: Vec<&RegisteredSlot<H>> = inner
        .registry
        .slots
        .iter()
        .filter(|s| s.menu.is_some())
        .collect();
    let slot = match menu {
        Some(name) => inner.registry.slot(name),
        None if menus.len() == 1 => menus.first().copied(),
        None => None,
    };
    let Some((slot, definition)) = slot.and_then(|s| s.menu.as_ref().map(|m| (s, m))) else {
        return Err(crate::error::ConfigError::new(match menu {
            Some(name) => format!("menu {name} is not registered"),
            None => "resolve_navigation needs a menu unless exactly one is registered".to_owned(),
        }));
    };
    let Some(resolved) = resolved else {
        return Ok(NavigationMenu {
            menu: slot.name.clone(),
            status: "default",
            reason: Some(MenuDefaultReason::SignedOut),
            feature: None,
            diagnostic_id: None,
            items: Vec::new(),
            preview: None,
        });
    };
    let pages_surface = definition.pages.as_ref().map(|p| p.surface.as_str());
    let pages = async {
        match pages_surface {
            Some(surface) => list_navigation(inner, Some(resolved), Some(surface)).await,
            None => Vec::new(),
        }
    };
    let (pages, found) = join(pages, profile_for(inner, slot, definition, resolved)).await;
    let roles = &resolved.context.actor.roles;
    let entries: Vec<Candidate> = definition
        .entries
        .iter()
        .filter(|e| {
            e.roles
                .as_ref()
                .is_none_or(|r| r.iter().any(|x| roles.contains(x)))
        })
        .map(|e| Candidate {
            key: format!("entry:{}", e.id),
            label: e.label.clone(),
            href: e.href.clone(),
        })
        .collect();
    let page_links: Vec<Candidate> = match &definition.pages {
        None => Vec::new(),
        Some(nav) => pages
            .iter()
            .map(|page| Candidate {
                key: format!("page:{}", page.slug),
                label: page.label.clone(),
                href: nav.href.replace("{slug}", &page.slug),
            })
            .collect(),
    };
    let profile = match &found {
        Found::Profile { profile, .. } => Some(profile),
        Found::Default(..) => None,
    };
    let items = arrange_menu(&definition.entries, &entries, &page_links, profile);
    let preview = preview.then(|| {
        json!({
            "definition": {"entries": definition.entries.iter().map(|e| json!({"id": e.id, "reserved": e.reserved})).collect::<Vec<_>>()},
            "entries": entries.iter().map(Candidate::json).collect::<Vec<_>>(),
            "pages": page_links.iter().map(Candidate::json).collect::<Vec<_>>(),
            "profile": profile.cloned().unwrap_or(Value::Null),
        })
    });
    let (status, reason, feature, diagnostic_id) = match found {
        Found::Profile { feature, .. } => ("customized", None, Some(feature), None),
        Found::Default(reason, id) => ("default", Some(reason), None, id),
    };
    Ok(NavigationMenu {
        menu: slot.name.clone(),
        status,
        reason,
        feature,
        diagnostic_id,
        items,
        preview,
    })
}
