//! What the fake runtime (`fake_runtime.rs`) answers for feature pages, the main menu and the
//! overview region, scripted per test (nextest runs each test in its own process, so the
//! scripts are process-wide):
//!
//! - `/v1/resolve-page`: the scripted page whose slug the request names, else no page;
//! - `/v1/resolve-navigation`: the scripted entries (none by default);
//! - `/v1/resolve-slot` for `console.main` and `overview.main`: the scripted answer, else no
//!   panel (the host's default).
//!
//! [`down`] makes all three a signed 500, as a runtime that cannot answer.

use std::sync::Mutex;
use std::sync::atomic::{AtomicBool, Ordering};

use serde_json::{Value, json};

static PAGES: Mutex<Vec<Value>> = Mutex::new(Vec::new());
static ENTRIES: Mutex<Vec<Value>> = Mutex::new(Vec::new());
static SLOTS: Mutex<Vec<(String, Value)>> = Mutex::new(Vec::new());
static DOWN: AtomicBool = AtomicBool::new(false);

/// The slots scripted here; every other slot keeps the fake's hint-based answers.
const SCRIPTED_SLOTS: [&str; 2] = ["console.main", "overview.main"];

/// Serves `page` (a `page-resolution` page) for its slug.
pub fn page(page: Value) {
    PAGES.lock().unwrap().push(page);
}

/// The navigation entries of the page surface.
pub fn entries(entries: Vec<Value>) {
    *ENTRIES.lock().unwrap() = entries;
}

/// Answers `slot` with this one panel.
pub fn slot(slot: &str, panel: Value) {
    SLOTS.lock().unwrap().push((slot.to_owned(), panel));
}

/// Pages, navigation, the menu and the region all fail (signed 500).
pub fn down() {
    DOWN.store(true, Ordering::SeqCst);
}

/// The answer for a verified request, or `None` for the fake's own routes.
pub(super) fn answer(path: &str, request: &Value) -> Option<(u16, Value)> {
    let trace = request["context"]["traceId"].clone();
    let slot = request["slot"].as_str().unwrap_or_default();
    let ours = match path {
        "/v1/resolve-page" | "/v1/resolve-navigation" => true,
        "/v1/resolve-slot" => SCRIPTED_SLOTS.contains(&slot),
        _ => false,
    };
    if !ours {
        return None;
    }
    if DOWN.load(Ordering::SeqCst) {
        return Some((500, json!({ "error": "internal" })));
    }
    let body = match path {
        "/v1/resolve-page" => {
            let slug = request["slug"].as_str().unwrap_or_default();
            let page = PAGES.lock().unwrap().iter().find(|page| page["slug"] == slug).cloned();
            match page {
                Some(page) => json!({ "generation": 3, "traceId": trace, "page": page }),
                None => json!({ "generation": 3, "traceId": trace }),
            }
        }
        "/v1/resolve-navigation" => {
            json!({ "generation": 3, "traceId": trace, "entries": *ENTRIES.lock().unwrap() })
        }
        _ => {
            let panels: Vec<Value> = SLOTS
                .lock()
                .unwrap()
                .iter()
                .filter(|(name, _)| name == slot)
                .map(|(_, panel)| panel.clone())
                .collect();
            json!({ "generation": 3, "traceId": trace, "panels": panels })
        }
    };
    Some((200, body))
}

/// A navigation entry for a top-level page.
pub fn entry(feature: &str, slug: &str, label: &str, order: i64) -> Value {
    json!({
        "feature": feature,
        "page": slug,
        "slug": slug,
        "title": label,
        "navigation": { "label": label, "order": order }
    })
}

/// A menu profile panel (`{ type: "menu", items, hidden }`).
pub fn menu_profile(items: &Value, hidden: &Value) -> Value {
    json!({
        "feature": "console-menu",
        "panelId": "main-menu",
        "tree": { "protocol": 1, "data": {}, "root": { "type": "menu", "items": items, "hidden": hidden } },
        "data": {}
    })
}

/// A layout of the overview: activity first, then a note, then what needs attention.
pub fn overview_layout() -> Value {
    json!({
        "feature": "console-overview",
        "panelId": "overview-layout",
        "tree": {
            "protocol": 1,
            "data": {},
            "root": {
                "type": "stack",
                "children": [
                    { "type": "hostBlock", "block": "recentActivity" },
                    { "type": "text", "value": "Release train leaves on Thursdays.", "tone": "muted" },
                    { "type": "hostBlock", "block": "needsAttention" }
                ]
            }
        },
        "data": {}
    })
}

/// The release-notes page: notes about one application (`?app=`), listed and added on the page.
pub fn release_notes_page() -> Value {
    let notes = json!({ "query": { "collection": "notes", "where": { "app": { "bind": "slot.app" } }, "limit": 20 } });
    let resolved = |app: &str| json!({ "query": { "collection": "notes", "where": { "app": app }, "limit": 20 } });
    json!({
        "slug": "release-notes",
        "title": "Release notes",
        "panel": {
            "feature": "console-release-notes",
            "panelId": "release-notes",
            "tree": {
                "protocol": 1,
                "data": { "notes": notes },
                "root": {
                    "type": "stack",
                    "children": [
                        {
                            "type": "list",
                            "items": { "bind": "data.notes.items" },
                            "item": { "type": "text", "value": { "bind": "item.body.text" } }
                        },
                        {
                            "type": "form",
                            "id": "add",
                            "submitLabel": "Add note",
                            "submit": { "createRecord": { "collection": "notes", "set": { "app": { "bind": "slot.app" } } } },
                            "children": [
                                { "type": "input", "inputType": "text", "name": "text", "label": "Note", "maxLength": 200 }
                            ]
                        }
                    ]
                }
            },
            "data": { "notes": resolved("{app}") },
            "collections": {
                "notes": {
                    "version": 1,
                    "description": "Release notes about one application.",
                    "record": {
                        "type": "object",
                        "additionalProperties": false,
                        "properties": {
                            "app": { "type": "string", "minLength": 1, "maxLength": 128 },
                            "text": { "type": "string", "minLength": 1, "maxLength": 200 }
                        },
                        "required": ["app", "text"]
                    },
                    "indexes": ["app"],
                    "maxRecordBytes": 1024,
                    "maxRecordsPerTenant": 100,
                    "access": { "class": "app-records", "anchor": "app" }
                }
            },
            "forms": { "add": { "createRecord": { "collection": "notes", "set": { "app": "{app}" } } } }
        }
    })
}

/// [`release_notes_page`] resolved for application `app` (the runtime binds the page context).
pub fn release_notes_for(app: &str) -> Value {
    let text = release_notes_page().to_string().replace("{app}", app);
    serde_json::from_str(&text).unwrap()
}
