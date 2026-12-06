//! Plain-language text for decisions: what a fact changes, why it needs a review or is refused,
//! and a supported alternative when the facts allow one. A fact's summary (`describe`) is what
//! the Console shows providers, ids included; a reason's message (`tenant_clause`) is what Studio
//! shows tenant admins: page titles instead of page ids, what an action does instead of its name,
//! and never a rule id or the provider's name (Studio's own sentence names the host).

use std::collections::BTreeMap;

use crate::change_facts::{
    AudienceChange, CapabilityUse, Fact, GuardChange, NavigationArrange, NavigationHide,
    RegionChange, RegionReplace, SchemaIssue,
};

/// Page titles by page id, from the facts of one change that carry them.
pub(super) fn page_titles(facts: &[Fact]) -> BTreeMap<String, String> {
    facts
        .iter()
        .filter_map(|fact| match fact {
            Fact::PageAdded { page, title, .. } | Fact::PageRemoved { page, title, .. } => {
                Some((page.clone(), title.clone()))
            }
            _ => None,
        })
        .collect()
}

/// A page as a tenant reads it: its title when the change carries it, else its id.
fn page_name(page: &str, titles: &BTreeMap<String, String>) -> String {
    titles.get(page).map_or_else(
        || page.to_owned(),
        |title| format!("\u{201c}{title}\u{201d}"),
    )
}

/// What a contract capability does, from its description (its name when there is none).
fn capability_words(capability: &CapabilityUse) -> String {
    let words = sentence(&capability.description);
    if words.trim().is_empty() {
        capability.name.clone()
    } else {
        format!("\u{201c}{words}\u{201d}")
    }
}

/// What the fact changes, for a tenant admin: like [`describe`], with page titles and what an
/// action or read does instead of its id.
pub(super) fn tenant_clause(
    fact: &Fact,
    titles: &BTreeMap<String, String>,
    slots: &BTreeMap<String, String>,
) -> String {
    match fact {
        Fact::AudienceInitial { page, roles, .. } => match roles {
            Some(roles) => format!(
                "shows the page {} to {}",
                page_name(page, titles),
                list(roles)
            ),
            None => format!(
                "shows the page {} to every role that can open this kind of page",
                page_name(page, titles)
            ),
        },
        Fact::AudienceWidened(AudienceChange { page, roles, .. }) => {
            format!(
                "opens the page {} to {}",
                page_name(page, titles),
                list(roles)
            )
        }
        Fact::AudienceNarrowed(AudienceChange { page, roles, .. }) => {
            format!(
                "closes the page {} to {}",
                page_name(page, titles),
                list(roles)
            )
        }
        Fact::Presentation {
            page: Some(page), ..
        } => format!("changes how the page {} looks", page_name(page, titles)),
        Fact::ResourceRead(capability) => format!("reads {}", capability_words(capability)),
        Fact::ActionUse(capability) => {
            format!("uses the action {}", capability_words(capability))
        }
        _ => describe_in(fact, slots),
    }
}

/// Whether the fact is about a panel the feature shows in a slot on a page of the app.
pub(super) fn is_panel(fact: &Fact) -> bool {
    matches!(fact, Fact::Unclassified { reason, .. }
        if matches!(reason.as_str(), "panel.added" | "panel.removed" | "manifest.ui"))
}

/// A host slot as people know it, from the first sentence of its contract description ("the
/// sidebar of the job details page"); its name when the contract says nothing.
fn slot_name(slot: &str, slots: &BTreeMap<String, String>) -> String {
    let words = slots.get(slot).map(|description| sentence(description));
    let Some(words) = words.filter(|words| !words.trim().is_empty()) else {
        return slot.to_owned();
    };
    let mut chars = words.chars();
    let lowered: String = chars
        .next()
        .map(|first| first.to_lowercase().chain(chars).collect())
        .unwrap_or_default();
    if lowered.starts_with("the ") || lowered.starts_with("a ") {
        lowered
    } else {
        format!("the {lowered}")
    }
}

fn list(items: &[String]) -> String {
    match items {
        [] => "nobody".to_owned(),
        [one] => one.clone(),
        [init @ .., last] => format!("{} and {last}", init.join(", ")),
    }
}

/// "1 page", "4 pages".
pub(super) fn count(n: u32, one: &str, many: &str) -> String {
    if n == 1 {
        format!("1 {one}")
    } else {
        format!("{n} {many}")
    }
}

/// The page and collection totals, as "4 pages and 1 collection".
pub(super) fn totals(pages: u32, collections: u32) -> String {
    format!(
        "{} and {}",
        count(pages, "page", "pages"),
        count(collections, "collection", "collections")
    )
}

/// What an unclassified change does, by the deriver's reason; the reason code itself is never
/// shown. Unknown reasons fall back to naming the subject.
fn unclassified(reason: &str, subject: &str, slots: &BTreeMap<String, String>) -> String {
    match reason {
        "action.removed" => format!("stops using the action {subject}"),
        "resource.removed" => format!("stops reading {subject}"),
        "page.slug" => format!("moves a page to the address {subject}"),
        "page.records" => format!("lets a page use {subject} records it did not use before"),
        "page.transition" => {
            format!("lets people move {subject} records on a board in a way they could not before")
        }
        // A panel on a page of the app (Studio "Add something here", ADR-0040), or a handwritten one.
        "panel.added" => format!("adds a panel to {}", slot_name(subject, slots)),
        "panel.removed" => format!("removes its panel from {}", slot_name(subject, slots)),
        "manifest.ui" => format!("changes its panel in {}", slot_name(subject, slots)),
        "manifest.requires" if subject.starts_with("slot:") => format!(
            "changes what it needs from {}",
            slot_name(subject.trim_start_matches("slot:"), slots)
        ),
        "manifest.tests" => "changes the feature's tests".to_owned(),
        "manifest.protocol" => format!("moves the feature to protocol version {subject}"),
        _ => format!("changes something Eachform can't classify ({subject})"),
    }
}

/// What the fact changes, as a short clause ("uses the action jobs.recordInspection").
#[cfg(test)]
pub(super) fn describe(fact: &Fact) -> String {
    describe_in(fact, &BTreeMap::new())
}

/// [`describe`], naming slots as `slots` (their contract descriptions) says.
pub(super) fn describe_in(fact: &Fact, slots: &BTreeMap<String, String>) -> String {
    match fact {
        // The feature is named by the surrounding screen (a tenant's own feature has a generated id
        // and a display name only the control plane knows), so the clause doesn't repeat its id.
        Fact::FeatureAdded { version, .. } => {
            format!("adds it as a new feature, version {version}")
        }
        Fact::PageAdded { title, .. } => format!("adds the page \u{201c}{title}\u{201d}"),
        Fact::PageRemoved { title, .. } => format!("removes the page \u{201c}{title}\u{201d}"),
        Fact::AudienceInitial { page, roles, .. } => match roles {
            Some(roles) => format!("shows the page {page} to {}", list(roles)),
            None => format!("shows the page {page} to every role its surface admits"),
        },
        Fact::AudienceWidened(AudienceChange { page, roles, .. }) => {
            format!("opens the page {page} to {}", list(roles))
        }
        Fact::AudienceNarrowed(AudienceChange { page, roles, .. }) => {
            format!("closes the page {page} to {}", list(roles))
        }
        Fact::Presentation { page, .. } => match page {
            Some(page) => format!("changes how the page {page} looks"),
            None => "changes the feature's description".to_owned(),
        },
        Fact::CollectionAdded { collection, .. } => {
            format!("adds its own records, \u{201c}{collection}\u{201d}")
        }
        Fact::SchemaAdditive {
            collection,
            fields,
            choices,
            ..
        } => {
            let mut parts = Vec::new();
            if !fields.is_empty() {
                parts.push(format!("adds the optional {}", fields_word(fields)));
            }
            for choice in choices {
                let values: Vec<String> = choice
                    .values
                    .iter()
                    .map(|value| format!("\u{201c}{value}\u{201d}"))
                    .collect();
                parts.push(format!(
                    "adds {} {} to {}",
                    if values.len() == 1 {
                        "the choice"
                    } else {
                        "the choices"
                    },
                    list(&values),
                    choice.field
                ));
            }
            if parts.is_empty() {
                format!("changes the {collection} records in a way saved records keep")
            } else {
                format!("{} on {collection}", list(&parts))
            }
        }
        Fact::SchemaRetained {
            collection, fields, ..
        } => format!(
            "restores a {collection} layout without {}, which saved records keep",
            list(fields)
        ),
        Fact::SchemaBreaking {
            collection, issues, ..
        } => breaking(collection, issues),
        Fact::RecordsOperations { collection, .. } => {
            format!("changes what its pages can do with {collection} records")
        }
        Fact::ResourceRead(CapabilityUse { name, .. }) => format!("reads {name}"),
        Fact::ActionUse(CapabilityUse {
            name, description, ..
        }) => format!("uses the action {name} ({})", sentence(description)),
        Fact::GuardAdded(GuardChange { hook, .. }) => format!("adds a check on {hook}"),
        Fact::GuardChanged(GuardChange { hook, .. }) => format!("changes the check on {hook}"),
        Fact::GuardRemoved(GuardChange { hook, .. }) => format!("removes the check on {hook}"),
        Fact::AutomationAdded(reserved) => format!("adds an automation ({})", reserved.subject),
        Fact::RegionReplace(region) => region_phrase(region),
        Fact::NavigationArrange(arrange) => arrange_phrase(arrange),
        Fact::NavigationHide(hide) => hide_phrase(hide),
        Fact::Unclassified {
            reason, subject, ..
        } => unclassified(reason, subject, slots),
        Fact::Limits { pages, collections } => format!("has {}", totals(*pages, *collections)),
    }
}

fn fields_word(fields: &[String]) -> String {
    if fields.len() == 1 {
        format!("field {}", list(fields))
    } else {
        format!("fields {}", list(fields))
    }
}

fn field_of(issue: &SchemaIssue) -> &str {
    issue
        .at
        .split_once('.')
        .map_or(issue.at.as_str(), |(_, field)| field)
}

fn breaking(collection: &str, issues: &[SchemaIssue]) -> String {
    let parts: Vec<String> = issues
        .iter()
        .map(|issue| match issue.code.as_str() {
            "required_added" => format!("makes {} required", field_of(issue)),
            "property_removed" => format!("removes the field {}", field_of(issue)),
            "version_decreased" => "goes back to an older layout".to_owned(),
            "collection_removed" => "removes the collection".to_owned(),
            code => format!("changes {} ({code})", issue.at),
        })
        .collect();
    format!(
        "{} on {collection} records that are already saved",
        list(&parts)
    )
}

/// The first sentence of a contract description, without its full stop.
/// "rearranges the job page", or for a removed layout "gives the job page its usual layout back".
fn region_phrase(region: &RegionReplace) -> String {
    let label = lower_first(&region.label);
    match region.change {
        RegionChange::Removed => format!("gives {label} its usual layout back"),
        RegionChange::Added | RegionChange::Changed => format!("rearranges {label}"),
    }
}

/// "arranges the main menu", or for a dropped profile "gives the main menu its usual order back"
/// (ADR-0041).
fn arrange_phrase(arrange: &NavigationArrange) -> String {
    let label = lower_first(&arrange.label);
    match arrange.change {
        RegionChange::Removed => format!("gives {label} its usual order back"),
        RegionChange::Added | RegionChange::Changed => format!("arranges {label}"),
    }
}

/// "hides “Team” from the main menu" (ADR-0041).
fn hide_phrase(hide: &NavigationHide) -> String {
    let labels: Vec<String> = hide
        .entries
        .iter()
        .map(|entry| format!("\u{201c}{}\u{201d}", entry.label))
        .collect();
    format!("hides {} from {}", list(&labels), lower_first(&hide.label))
}

/// `label` with its first letter in lower case, unless it starts an acronym ("CRM page").
pub(crate) fn lower_first(label: &str) -> String {
    let mut chars = label.chars();
    match (chars.next(), chars.next()) {
        (Some(first), Some(second)) if second.is_lowercase() || second == ' ' => {
            first.to_lowercase().chain(label.chars().skip(1)).collect()
        }
        _ => label.to_owned(),
    }
}

fn sentence(description: &str) -> String {
    let first = description.split(". ").next().unwrap_or(description);
    first.trim_end_matches('.').to_owned()
}

/// A change the tenant could make instead, when the fact allows one.
pub(super) fn alternative(fact: &Fact) -> Option<String> {
    match fact {
        Fact::SchemaBreaking {
            collection,
            issues,
            fields,
            ..
        } => {
            let required: Vec<String> = issues
                .iter()
                .filter(|issue| issue.code == "required_added")
                .map(|issue| field_of(issue).to_owned())
                .collect();
            if !required.is_empty() {
                return Some(format!(
                    "Make {} optional, or remove {}.",
                    list(&required),
                    if required.len() == 1 { "it" } else { "them" }
                ));
            }
            if issues.iter().any(|issue| issue.code == "version_decreased") {
                return Some(format!(
                    "Keep the current revision: its {collection} records{} would not survive the restore.",
                    if fields.is_empty() {
                        String::new()
                    } else {
                        format!(" ({})", list(fields))
                    }
                ));
            }
            let removed: Vec<String> = issues
                .iter()
                .filter(|issue| issue.code == "property_removed")
                .map(|issue| field_of(issue).to_owned())
                .collect();
            (!removed.is_empty()).then(|| {
                format!(
                    "Keep {} on {collection} and hide it on the pages instead.",
                    list(&removed)
                )
            })
        }
        Fact::AudienceInitial {
            surface_roles: Some(roles),
            within_surface: false,
            ..
        }
        | Fact::AudienceWidened(AudienceChange {
            surface_roles: Some(roles),
            within_surface: false,
            ..
        }) => Some(format!(
            "Keep the page to {}, which this kind of page is meant for, to publish without review.",
            list(roles)
        )),
        _ => None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::change_facts::AddedChoices;

    fn unclassified_fact(reason: &str, subject: &str) -> Fact {
        Fact::Unclassified {
            reason: reason.to_owned(),
            subject: subject.to_owned(),
            page: None,
        }
    }

    #[test]
    fn unclassified_changes_read_without_reason_codes() {
        assert_eq!(
            describe(&unclassified_fact(
                "action.removed",
                "jobs.recordInspection"
            )),
            "stops using the action jobs.recordInspection"
        );
        assert_eq!(
            describe(&unclassified_fact("page.transition", "issues")),
            "lets people move issues records on a board in a way they could not before"
        );
        // A panel names its slot as the contract describes it, else by name.
        let slots = BTreeMap::from([(
            "job.details.sidebar".to_owned(),
            "Sidebar of the job details page. The context is a hint.".to_owned(),
        )]);
        let panel = unclassified_fact("panel.added", "job.details.sidebar");
        assert_eq!(
            describe_in(&panel, &slots),
            "adds a panel to the sidebar of the job details page"
        );
        assert_eq!(describe(&panel), "adds a panel to job.details.sidebar");
        assert_eq!(
            describe_in(
                &unclassified_fact("manifest.ui", "job.details.sidebar"),
                &slots
            ),
            "changes its panel in the sidebar of the job details page"
        );
        assert_eq!(
            describe_in(
                &unclassified_fact("panel.removed", "job.details.sidebar"),
                &slots
            ),
            "removes its panel from the sidebar of the job details page"
        );
        assert_eq!(
            describe(&unclassified_fact("something.new", "x")),
            "changes something Eachform can't classify (x)"
        );
    }

    #[test]
    fn a_new_feature_is_not_named_by_its_id() {
        let fact = Fact::FeatureAdded {
            feature: "studio-tenant-0190".to_owned(),
            version: "1.0.0".to_owned(),
        };
        assert_eq!(describe(&fact), "adds it as a new feature, version 1.0.0");
    }

    fn additive(fields: &[&str], choices: Vec<AddedChoices>) -> Fact {
        Fact::SchemaAdditive {
            collection: "tasks".to_owned(),
            from_version: 1,
            to_version: 2,
            fields: fields.iter().map(|field| (*field).to_owned()).collect(),
            indexes: Vec::new(),
            changes: Vec::new(),
            choices,
            pages: Vec::new(),
        }
    }

    #[test]
    fn additive_changes_name_new_fields_and_new_choices() {
        let urgent = AddedChoices {
            field: "priority".to_owned(),
            values: vec!["urgent".to_owned()],
        };
        assert_eq!(
            describe(&additive(&[], vec![urgent.clone()])),
            "adds the choice \u{201c}urgent\u{201d} to priority on tasks"
        );
        assert_eq!(
            describe(&additive(&["dueDate"], vec![urgent])),
            "adds the optional field dueDate and adds the choice \u{201c}urgent\u{201d} to priority on tasks"
        );
        let two = AddedChoices {
            field: "priority".to_owned(),
            values: vec!["urgent".to_owned(), "someday".to_owned()],
        };
        assert_eq!(
            describe(&additive(&[], vec![two])),
            "adds the choices \u{201c}urgent\u{201d} and \u{201c}someday\u{201d} to priority on tasks"
        );
        assert_eq!(
            describe(&additive(&[], Vec::new())),
            "changes the tasks records in a way saved records keep"
        );
    }

    #[test]
    fn a_tenant_reads_page_titles_and_what_an_action_does() {
        let added = Fact::PageAdded {
            page: "crew-workspace".to_owned(),
            slug: "crew".to_owned(),
            title: "Crew workspace".to_owned(),
            surface: "custom.page".to_owned(),
            navigation: None,
        };
        let audience = Fact::AudienceInitial {
            page: "crew-workspace".to_owned(),
            surface: "custom.page".to_owned(),
            within_surface: false,
            roles: Some(vec!["technician".to_owned()]),
            surface_roles: None,
        };
        let titles = page_titles(&[added, audience.clone()]);
        assert_eq!(
            tenant_clause(&audience, &titles, &BTreeMap::new()),
            "shows the page \u{201c}Crew workspace\u{201d} to technician"
        );
        // The provider's summary keeps the id.
        assert_eq!(
            describe(&audience),
            "shows the page crew-workspace to technician"
        );
        let action = Fact::ActionUse(CapabilityUse {
            name: "jobs.addInternalNote".to_owned(),
            description: "Adds an internal note to a job. Only staff see it.".to_owned(),
            pages: Vec::new(),
        });
        assert_eq!(
            tenant_clause(&action, &titles, &BTreeMap::new()),
            "uses the action \u{201c}Adds an internal note to a job\u{201d}"
        );
    }

    #[test]
    fn totals_use_singular_for_one() {
        assert_eq!(totals(4, 1), "4 pages and 1 collection");
        assert_eq!(totals(1, 0), "1 page and 0 collections");
    }
}
