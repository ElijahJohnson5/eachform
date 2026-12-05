//! Plain-language text for decisions: what a fact changes, why it needs a review or is refused,
//! and a supported alternative when the facts allow one. Studio shows it to tenant admins and
//! the Console to providers; ids stay in parentheses for provider staff.

use crate::change_facts::{AudienceChange, CapabilityUse, Fact, GuardChange, SchemaIssue};

fn list(items: &[String]) -> String {
    match items {
        [] => "nobody".to_owned(),
        [one] => one.clone(),
        [init @ .., last] => format!("{} and {last}", init.join(", ")),
    }
}

/// What the fact changes, as a short clause ("uses the action jobs.recordInspection").
pub(super) fn describe(fact: &Fact) -> String {
    match fact {
        Fact::FeatureAdded { feature, version } => format!("adds the feature {feature} {version}"),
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
            collection, fields, ..
        } => {
            if fields.is_empty() {
                format!("changes the {collection} records in a way saved records keep")
            } else {
                format!("adds the optional {} to {collection}", fields_word(fields))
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
        Fact::RegionReplace(reserved) => {
            format!("replaces a part of the app ({})", reserved.subject)
        }
        Fact::Unclassified {
            reason, subject, ..
        } => {
            format!("changes something that is not classified automatically ({reason}: {subject})")
        }
        Fact::Limits { pages, collections } => {
            format!("has {pages} pages and {collections} collections")
        }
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
