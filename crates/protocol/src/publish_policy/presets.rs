//! The three presets (adaptive experience plan §6.3). A provider starts from one and edits the
//! rules; every preset has the mandatory floors and `review` or `permit` as its default.

use super::types::{
    AllTenants, AutoPublish, FactKinds, MANDATORY_FLOORS, Outcome, PUBLISH_POLICY_VERSION,
    PolicyLimits, PolicyMatch, PolicyPreview, PolicyRule, PolicyTenants, Preset, PreviewData,
    PublishPolicy, Publishers,
};

/// The plan's limits: 30 pages, 20 collections, 20 automatic publications an hour per tenant.
pub const DEFAULT_LIMITS: PolicyLimits = PolicyLimits {
    pages_per_tenant: 30,
    collections_per_tenant: 20,
    auto_publishes_per_hour: 20,
};

/// The id of the Recommended preset's per-action rule: the actions tenants may use without
/// review (the Console's "Tenants can use without review" switches).
pub const NO_REVIEW_ACTIONS_RULE: &str = "no-review-actions";

fn policy(preset: Preset, rules: Vec<PolicyRule>, default: Outcome) -> PublishPolicy {
    PublishPolicy {
        policy_version: PUBLISH_POLICY_VERSION,
        preset,
        tenants: PolicyTenants {
            auto_publish: AutoPublish::All(AllTenants::All),
        },
        publishers: Publishers::HostDecides,
        rules,
        default,
        limits: DEFAULT_LIMITS,
        floors: MANDATORY_FLOORS,
        preview: Some(PolicyPreview {
            data: PreviewData::LiveReadOnly,
        }),
    }
}

fn kinds(kinds: &[&str]) -> FactKinds {
    match kinds {
        [one] => FactKinds::One((*one).to_owned()),
        many => FactKinds::Many(many.iter().map(|kind| (*kind).to_owned()).collect()),
    }
}

fn rule(id: &str, when: PolicyMatch, then: Outcome) -> PolicyRule {
    PolicyRule {
        id: id.to_owned(),
        description: None,
        when,
        then,
    }
}

fn facts(of: &[&str]) -> PolicyMatch {
    PolicyMatch {
        fact: kinds(of),
        within_surface: None,
        surface: None,
        action: None,
        resource: None,
        hook: None,
        reason: None,
    }
}

/// "Review everything": every change waits for a provider review (the behavior before publish
/// policies; existing environments start here).
#[must_use]
pub fn review_everything() -> PublishPolicy {
    policy(Preset::ReviewEverything, Vec::new(), Outcome::Review)
}

/// "Recommended", exactly as plan §6.3 shows it, with `no_review_actions` as the actions tenants
/// may use without review (empty until the provider switches one on).
#[must_use]
pub fn recommended(no_review_actions: Vec<String>) -> PublishPolicy {
    let rules = vec![
        rule(
            "audience-outside-surface",
            PolicyMatch {
                within_surface: Some(false),
                ..facts(&["audience.initial", "audience.widened"])
            },
            Outcome::Review,
        ),
        // Hiding a host entry from a menu (ADR-0041): presentation, but it changes what the
        // whole team finds in the provider's product, so the provider sees it once.
        rule(
            "hidden-menu-entries",
            facts(&["navigation.hide"]),
            Outcome::Review,
        ),
        rule(
            "new-features-and-pages",
            facts(&["feature.added", "page.added", "page.removed"]),
            Outcome::Permit,
        ),
        rule(
            "audience-within-surface",
            facts(&["audience.initial", "audience.widened", "audience.narrowed"]),
            Outcome::Permit,
        ),
        rule(
            "presentation",
            facts(&["presentation", "navigation.arrange"]),
            Outcome::Permit,
        ),
        rule(
            "own-data",
            facts(&[
                "collection.added",
                "schema.additive",
                "schema.retained",
                "records.operations",
            ]),
            Outcome::Permit,
        ),
        rule(
            "authorable-reads",
            facts(&["resource.read"]),
            Outcome::Permit,
        ),
        rule(
            NO_REVIEW_ACTIONS_RULE,
            PolicyMatch {
                action: Some(no_review_actions),
                ..facts(&["action.use"])
            },
            Outcome::Permit,
        ),
    ];
    policy(Preset::Recommended, rules, Outcome::Review)
}

/// "Open": everything but the floors goes live.
#[must_use]
pub fn open() -> PublishPolicy {
    policy(Preset::Open, Vec::new(), Outcome::Permit)
}

/// A preset by name (`review-everything`, `recommended`, `open`).
#[must_use]
pub fn preset(name: &str) -> Option<PublishPolicy> {
    match name {
        "review-everything" => Some(review_everything()),
        "recommended" => Some(recommended(Vec::new())),
        "open" => Some(open()),
        _ => None,
    }
}
