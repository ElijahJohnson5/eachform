//! The Console's contract (plan §4.1): what the Console offers its organizations' features,
//! declared once through the SDK. The same registrations serve the running Console, the
//! `eachform-describe` probe and `console:setup`, so the contract a runtime enforces is the
//! one the Console serves.
//!
//! - **Read-only** (D5): seven list resources, each authorized with the member's own
//!   abilities and scoped to their organization; one action, `features.addNote`
//!   (`notes.rs`), which pages of `custom.page` may call.
//! - **Slots** on the feature page, the review page and the overview; the `custom.page`
//!   surface; the main menu; the overview's `overview.main` region. None lists permissions of
//!   its own: a panel, page or layout needs exactly the permissions of what it reads and calls.
//! - **Guard hooks** only on `publication.approve` and `installation.install`, evaluated inside
//!   those writes' transactions (`guards.rs`).
//! - **D4**: no hook and no region ever sits on a recovery path ([`RECOVERY_PATHS`]); the
//!   check runs on every build, so such a registration stops the Console at startup.

use std::sync::Arc;

use eachform_server::{
    AccessClassOptions, ActionOptions, ActionRunner, Anchor, CatalogOptions, ComponentOptions, EachformServerBuilder,
    HookOptions, NavEntry, NavPages, NavigationOptions, PageNavigation, PageSurfaceOptions, RegionOptions,
    ResourceOptions, SlotOptions,
};
use serde_json::Value;

use crate::eachform::notes::{self, AddNote};
use crate::eachform::resources::{ConsoleResource, Kind};
use crate::eachform::schemas;
use crate::eachform::{ConsoleSession, access};

const VERSION: &str = "1.0.0";

/// Membership roles, as the trusted context names them.
pub const ROLES: [(&str, &str); 4] = [
    (
        "owner",
        "Runs the organization: everything engineers and publishers do, plus members and credentials.",
    ),
    (
        "engineer",
        "Builds features: registers contracts, pushes drafts and starts builds.",
    ),
    (
        "publisher",
        "Ships features: approves releases, installs them and activates contracts.",
    ),
    ("viewer", "Looks around without changing anything."),
];

/// Read permissions, one per resource, and the one write permission.
pub const PERMISSIONS: [(&str, &str); 8] = [
    ("apps.read", "See the organization's applications."),
    ("environments.read", "See an application's environments."),
    ("features.read", "See an application's features."),
    (
        "installations.read",
        "See which features are installed for which tenants, and whether they are on.",
    ),
    ("reviews.read", "See publication requests and how they were decided."),
    (
        "activity.read",
        "See what tenants published, restored and asked for lately.",
    ),
    (
        "members.read",
        "See who belongs to the organization and their role (names only, no emails).",
    ),
    ("features.notes.write", "Add internal notes to a feature."),
];

/// Operations that remove a feature or let people back in (D4). A broken Console feature must
/// never block them, so no guard hook and no replaceable region is ever registered on them.
pub const RECOVERY_PATHS: [&str; 10] = [
    "suspend",
    "disable",
    "rollback",
    "kill",
    "turnOff",
    "member",
    "invitation",
    "credential",
    "token",
    "revoke",
];

/// The only guard hooks the Console offers.
pub const HOOKS: [&str; 2] = ["publication.approve", "installation.install"];

/// The Console's resources, in contract order.
pub const RESOURCES: [Kind; 7] = [
    Kind::Apps,
    Kind::Environments,
    Kind::Features,
    Kind::Installations,
    Kind::Reviews,
    Kind::Activity,
    Kind::Members,
];

/// Every registration of the Console's contract, on a builder for `app_id`/`environment`.
pub fn register(builder: EachformServerBuilder<ConsoleSession>) -> EachformServerBuilder<ConsoleSession> {
    let mut builder = builder;
    for (name, description) in ROLES {
        builder = builder.role(name, description);
    }
    for (name, description) in PERMISSIONS {
        builder = builder.permission(name, description);
    }
    for kind in RESOURCES {
        builder = builder.resource(kind.name(), resource(kind));
    }
    builder
        .action_with(
            notes::ACTION,
            add_note(),
            ActionRunner::new(AddNote).timeout_ms(notes::TIMEOUT_MS),
        )
        .hook("publication.approve", approve())
        .hook("installation.install", install())
        .slot(
            "feature.details.sidebar",
            slot(
                "Beside a feature's page, under its status. The context names the application and the feature.",
                schemas::feature_page(),
            ),
        )
        .slot(
            "review.request.sidebar",
            slot(
                "Beside a publication request, next to Approve and Refuse. The context names the application, the environment and the request.",
                schemas::review_page(),
            ),
        )
        .slot(
            "overview.attention",
            slot(
                "On an application's overview, above \"Needs your attention\". The context names the application.",
                schemas::app(),
            ),
        )
        .page_surface("custom.page", custom_page())
        .block("needsAttention", block("Needs your attention", "What waits for the provider in this application: reviews, failed builds, runtimes behind."))
        .block("recentActivity", block("Recent activity", "What tenants published, restored and asked for lately in this application."))
        .region("overview.main", overview())
        .navigation("console.main", menu())
}

fn resource_names() -> Vec<String> {
    RESOURCES.iter().map(|kind| kind.name().to_owned()).collect()
}

fn resource(kind: Kind) -> ResourceOptions<ConsoleSession> {
    let mut options = ResourceOptions::new(
        VERSION,
        kind.description(),
        kind.input(),
        kind.output(),
        ConsoleResource(kind),
    );
    options.permissions = vec![kind.permission().to_owned()];
    options.catalog = Some(CatalogOptions {
        authorable: Some(true),
        meaning: Some(kind.meaning().to_owned()),
        ..CatalogOptions::default()
    });
    options
}

fn add_note() -> ActionOptions {
    ActionOptions {
        version: VERSION.to_owned(),
        description: "Adds an internal note to a feature, visible to the organization's members.".to_owned(),
        input: schemas::add_note_input(),
        output: schemas::add_note_output(),
        permissions: vec!["features.notes.write".to_owned()],
        // Authorable, but the Console's own publish policy reviews every page that uses it: no
        // rule lets an action go live unreviewed until a provider switches it on.
        catalog: Some(CatalogOptions {
            authorable: Some(true),
            meaning: Some(
                "Adds a note, visible to every member of the organization, to one of an application's features, named by the application's and the feature's slugs. Owners, engineers and publishers may add notes; viewers may not.".to_owned(),
            ),
            effect: Some("Adds one note to the feature; nothing else changes.".to_owned()),
            roles: Some(access::WRITERS.iter().map(|&role| role.to_owned()).collect()),
            ..CatalogOptions::default()
        }),
    }
}

fn hook(description: &str, input: Value) -> HookOptions {
    HookOptions {
        version: VERSION.to_owned(),
        description: description.to_owned(),
        input,
        deadline_ms: 100,
        catalog: Some(CatalogOptions {
            authorable: Some(true),
            ..CatalogOptions::default()
        }),
        ..HookOptions::default()
    }
}

fn approve() -> HookOptions {
    hook(
        "Before a provider approves a tenant's publication request. A guard may refuse it with a reason the reviewer reads.",
        schemas::approve_input(),
    )
}

fn install() -> HookOptions {
    hook(
        "Before a provider installs or moves a feature for a tenant. A guard may refuse it with a reason.",
        schemas::install_input(),
    )
}

fn slot(description: &str, context: Value) -> SlotOptions<ConsoleSession> {
    SlotOptions {
        version: VERSION.to_owned(),
        description: description.to_owned(),
        context,
        // None of their own: a panel needs the permissions of what it reads, each granted per
        // installation and checked by the runtime per panel.
        permissions: Vec::new(),
        resources: resource_names(),
        ..SlotOptions::default()
    }
}

fn custom_page() -> PageSurfaceOptions<ConsoleSession> {
    PageSurfaceOptions {
        version: VERSION.to_owned(),
        description: "A page of its own in the organization's Console, at /orgs/{org}/custom/{slug}, with an optional application (?app=) from the URL. Pages read only the listed resources, read and write feature records only through the app-records access class, and may add notes to a feature (features.addNote).".to_owned(),
        context: schemas::optional_app(),
        // None of its own: a page needs the permissions of what it reads and calls, each granted
        // per installation and checked by the runtime per page.
        permissions: Vec::new(),
        resources: resource_names(),
        actions: vec![notes::ACTION.to_owned()],
        navigation: Some(PageNavigation {
            placement: "main".to_owned(),
            description: "An entry in the Console's main menu".to_owned(),
        }),
        access_classes: vec![(access::APP_RECORDS.to_owned(), app_records())],
        authorize: Some(Arc::new(access::page)),
        catalog: Some(CatalogOptions {
            authorable: Some(true),
            meaning: Some(
                "A page of its own in the organization's Console, listed in its main menu, for every member of the organization; a page's audience can narrow it to roles. The context may name one of the organization's applications by slug.".to_owned(),
            ),
            roles: Some(ROLES.iter().map(|(name, _)| (*name).to_owned()).collect()),
            ..CatalogOptions::default()
        }),
        ..PageSurfaceOptions::default()
    }
}

/// Feature records about one of the organization's applications (`access.rs`).
fn app_records() -> AccessClassOptions<ConsoleSession> {
    let writers = || access::WRITERS.iter().map(|&role| role.to_owned()).collect::<Vec<_>>();
    AccessClassOptions {
        description: "Records about one application of the organization: every member reads and lists them; owners, engineers and publishers add and change them.".to_owned(),
        anchor: Anchor {
            entity: "app".to_owned(),
            context: Some("app".to_owned()),
        },
        operations: ["read", "list", "create", "update"].map(str::to_owned).to_vec(),
        roles: vec![("create".to_owned(), writers()), ("update".to_owned(), writers())],
        writable: None,
        authorize: Some(Arc::new(access::AppRecords)),
    }
}

fn block(label: &str, description: &str) -> ComponentOptions {
    ComponentOptions {
        version: VERSION.to_owned(),
        description: description.to_owned(),
        label: Some(label.to_owned()),
        props: schemas::app(),
        catalog: None,
    }
}

fn overview() -> RegionOptions<ConsoleSession> {
    RegionOptions {
        version: VERSION.to_owned(),
        description: "The body of an application's overview: what needs attention, then recent activity.".to_owned(),
        label: "Application overview".to_owned(),
        context: schemas::app(),
        blocks: vec!["needsAttention".to_owned(), "recentActivity".to_owned()],
        // None of its own, as for the slots: a layout needs the permissions of what it reads.
        permissions: Vec::new(),
        resources: resource_names(),
        catalog: Some(CatalogOptions {
            authorable: Some(true),
            meaning: Some(
                "The body of one application's overview, for every member: what needs the provider's attention, then what tenants did lately. A layout may reorder these two blocks, put them in columns and add read-only content around them.".to_owned(),
            ),
            ..CatalogOptions::default()
        }),
        ..RegionOptions::default()
    }
}

/// The organization's menu. Hrefs are below `/orgs/{org}`; the reserved entries (D4: where
/// people manage access and settings) trail the menu, and a feature never moves or hides them.
/// `settings` names the rail's Settings group, which the Console renders itself.
fn menu() -> NavigationOptions {
    let entry = |id: &str, label: &str, href: &str, reserved: bool| NavEntry {
        id: id.to_owned(),
        label: label.to_owned(),
        href: href.to_owned(),
        reserved,
        roles: None,
    };
    NavigationOptions {
        version: VERSION.to_owned(),
        description: "The Console's main menu for an organization.".to_owned(),
        label: "Main menu".to_owned(),
        entries: vec![
            entry("applications", "Applications", "/", false),
            entry("audit-log", "Audit log", "/audit", false),
            entry("settings", "Settings", "/settings", true),
            entry("members", "Members", "/members", true),
            entry("credentials", "Credentials", "/tokens", true),
        ],
        pages: Some(NavPages {
            surface: "custom.page".to_owned(),
            href: "/custom/{slug}".to_owned(),
        }),
        catalog: Some(CatalogOptions {
            authorable: Some(true),
            meaning: Some(
                "The organization's menu in the Console's side rail. A profile may reorder, rename, group and hide Applications, Audit log and the organization's feature pages; Settings, Members and Credentials always stay where they are. Hiding an entry never changes who may open it.".to_owned(),
            ),
            ..CatalogOptions::default()
        }),
        ..NavigationOptions::default()
    }
}

/// D4 over an exported contract: hooks are exactly [`HOOKS`], and no hook or region names a
/// recovery path.
///
/// # Errors
///
/// What breaks the rule, naming the registration.
pub fn check_recovery_paths(contract: &Value) -> Result<(), String> {
    let hooks: Vec<&String> = contract["hooks"]
        .as_object()
        .map(|h| h.keys().collect())
        .unwrap_or_default();
    let regions: Vec<&String> = contract["slots"]
        .as_object()
        .map(|slots| {
            slots
                .iter()
                .filter(|(_, slot)| slot.get("region").is_some())
                .map(|(name, _)| name)
                .collect()
        })
        .unwrap_or_default();
    let named = hooks
        .iter()
        .map(|name| ("hook", name))
        .chain(regions.iter().map(|name| ("region", name)));
    for (kind, name) in named {
        let lower = name.to_ascii_lowercase();
        if let Some(path) = RECOVERY_PATHS
            .iter()
            .find(|path| lower.contains(&path.to_ascii_lowercase()))
        {
            return Err(format!(
                "D4: the Console never puts a {kind} on a recovery path, but {kind} {name} names `{path}`."
            ));
        }
    }
    match hooks.iter().find(|name| !HOOKS.contains(&name.as_str())) {
        Some(extra) => Err(format!(
            "D4: the Console's only guard hooks are {}, not {extra}.",
            HOOKS.join(" and ")
        )),
        None => Ok(()),
    }
}
