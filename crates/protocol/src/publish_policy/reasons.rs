//! Plain-language text for decisions: what a fact changes, why it needs a review or is refused,
//! and a supported alternative when the facts allow one. A fact's summary (`describe`) is what
//! the Console shows providers, ids included; a reason's message (`tenant_clause`) is what Studio
//! shows tenant admins: page titles instead of page ids, what an action does instead of its name,
//! and never a rule id or the provider's name (Studio's own sentence names the host).

use std::collections::BTreeMap;

use crate::change_facts::{
    AudienceChange, CapabilityUse, Fact, GuardChange, RegionChange, RegionReplace, SchemaIssue,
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
pub(super) fn tenant_clause(fact: &Fact, titles: &BTreeMap<String, String>) -> String {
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
        _ => describe(fact),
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
fn unclassified(reason: &str, subject: &str) -> String {
    match reason {
        "action.removed" => format!("stops using the action {subject}"),
        "resource.removed" => format!("stops reading {subject}"),
        "page.slug" => format!("moves a page to the address {subject}"),
        "page.records" => format!("lets a page use {subject} records it did not use before"),
        "page.transition" => {
            format!("lets people move {subject} records on a board in a way they could not before")
        }
        "manifest.ui" => format!("changes the custom component {subject}"),
        "manifest.tests" => "changes the feature's tests".to_owned(),
        "manifest.protocol" => format!("moves the feature to protocol version {subject}"),
        _ => format!("changes something Eachform can't classify ({subject})"),
    }
}

/// What the fact changes, as a short clause ("uses the action jobs.recordInspection").
pub(super) fn describe(fact: &Fact) -> String {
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
        Fact::Unclassified {
            reason, subject, ..
        } => unclassified(reason, subject),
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
            tenant_clause(&audience, &titles),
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
            tenant_clause(&action, &titles),
            "uses the action \u{201c}Adds an internal note to a job\u{201d}"
        );
    }

    #[test]
    fn totals_use_singular_for_one() {
        assert_eq!(totals(4, 1), "4 pages and 1 collection");
        assert_eq!(totals(1, 0), "1 page and 0 collections");
    }
}
