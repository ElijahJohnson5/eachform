//! The publish policy evaluator (ADR-0027): pure and deterministic. Its only inputs are the
//! policy, the change facts the control plane derived from the built artifact, and counts the
//! control plane measured (the tenant's other features, its automatic publications in the last
//! hour, whether the revision carries a guard module). Nothing a plan or a model says reaches it.

use serde::{Deserialize, Serialize};

use std::collections::BTreeMap;

use super::reasons::{alternative, describe_in, is_panel, page_titles, tenant_clause, totals};
use super::types::{Outcome, PolicyFloors, PolicyMatch, PolicyRule, PublishPolicy};
use crate::change_facts::{AudienceChange, CapabilityUse, ChangeFacts, Fact, GuardChange};

/// What the control plane measured for one decision, besides the facts. Stored with each
/// decision, so a simulation replays it exactly.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PolicyInputs {
    /// The tenant's external id (`tenants.autoPublish`).
    pub tenant: String,
    /// Pages of the tenant's other installed features.
    pub other_pages: u32,
    /// Collections of the tenant's other installed features.
    pub other_collections: u32,
    /// The tenant's automatic publications in the last hour.
    pub auto_publishes_last_hour: u32,
    /// The revision carries a guard module (logic), whatever the facts say.
    pub guarded: bool,
    /// What the contract says each host slot the revision shows in is (its description), so a
    /// panel's reason names the place ("the sidebar of the job details page"), not the slot.
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub slots: BTreeMap<String, String>,
}

/// One fact's outcome.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct FactDecision {
    /// The fact kind.
    pub fact: String,
    /// The page, collection, resource, action or hook (empty for feature-wide facts).
    pub subject: String,
    /// What it changes, in plain language.
    pub summary: String,
    /// Its outcome after the floors.
    pub outcome: Outcome,
    /// The rule that matched (`None`: the policy's default, or `limits`).
    pub rule: Option<String>,
    /// The floor that made it stricter, if one did.
    pub floor: Option<String>,
}

/// Why a decision is `review` or `deny`, in plain language.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct DecisionReason {
    /// `rule`, `default`, `floor.<name>`, `limits.exceeded`, `tenant.scope`, `rate.limit` or
    /// `no.facts`.
    pub code: String,
    /// The outcome this reason leads to.
    pub outcome: Outcome,
    /// What happens and why.
    pub message: String,
    /// A supported change the tenant could make instead.
    pub alternative: Option<String>,
    /// The rule, for `rule` reasons.
    pub rule: Option<String>,
}

/// The outcome of evaluating a policy over one change.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PolicyDecision {
    /// `permit`, `review` or `deny`.
    pub outcome: Outcome,
    /// Each fact's outcome, in the facts' order.
    pub facts: Vec<FactDecision>,
    /// The ids of the rules that matched a fact, in rule order.
    pub rules: Vec<String>,
    /// Why it is not a permit (empty for a permit).
    pub reasons: Vec<DecisionReason>,
}

fn matcher_hit(list: Option<&Vec<String>>, value: Option<&str>) -> bool {
    match list {
        None => true,
        Some(list) => value.is_some_and(|value| list.iter().any(|item| item == value)),
    }
}

fn surface_of(fact: &Fact) -> Option<&str> {
    match fact {
        Fact::PageAdded { surface, .. }
        | Fact::AudienceInitial { surface, .. }
        | Fact::AudienceWidened(AudienceChange { surface, .. })
        | Fact::AudienceNarrowed(AudienceChange { surface, .. }) => Some(surface),
        _ => None,
    }
}

fn within_surface_of(fact: &Fact) -> Option<bool> {
    match fact {
        Fact::AudienceInitial { within_surface, .. }
        | Fact::AudienceWidened(AudienceChange { within_surface, .. })
        | Fact::AudienceNarrowed(AudienceChange { within_surface, .. }) => Some(*within_surface),
        _ => None,
    }
}

/// Whether `when` matches `fact`: its kind is listed and every matcher field present agrees.
#[must_use]
pub fn matches(when: &PolicyMatch, fact: &Fact) -> bool {
    if !when.fact.contains(fact.kind()) {
        return false;
    }
    if let Some(expected) = when.within_surface
        && within_surface_of(fact) != Some(expected)
    {
        return false;
    }
    let action = match fact {
        Fact::ActionUse(CapabilityUse { name, .. }) => Some(name.as_str()),
        _ => None,
    };
    let resource = match fact {
        Fact::ResourceRead(CapabilityUse { name, .. }) => Some(name.as_str()),
        _ => None,
    };
    let hook = match fact {
        Fact::GuardAdded(GuardChange { hook, .. })
        | Fact::GuardChanged(GuardChange { hook, .. })
        | Fact::GuardRemoved(GuardChange { hook, .. }) => Some(hook.as_str()),
        _ => None,
    };
    let reason = match fact {
        Fact::Unclassified { reason, .. } => Some(reason.as_str()),
        _ => None,
    };
    matcher_hit(when.surface.as_ref(), surface_of(fact))
        && matcher_hit(when.action.as_ref(), action)
        && matcher_hit(when.resource.as_ref(), resource)
        && matcher_hit(when.hook.as_ref(), hook)
        && matcher_hit(when.reason.as_ref(), reason)
}

/// The floor a fact kind falls under, with its outcome.
fn floor_of(fact: &Fact, floors: PolicyFloors) -> Option<(&'static str, Outcome)> {
    match fact {
        Fact::GuardAdded(_) | Fact::GuardChanged(_) | Fact::GuardRemoved(_) => {
            Some(("guard", floors.guard))
        }
        Fact::RegionReplace(_) => Some(("region.replace", floors.region_replace)),
        Fact::Unclassified { .. } => Some(("unclassified", floors.unclassified)),
        Fact::SchemaBreaking { .. } => Some(("schema.breaking", floors.schema_breaking)),
        _ => None,
    }
}

fn first_match<'a>(rules: &'a [PolicyRule], fact: &Fact) -> Option<&'a PolicyRule> {
    rules.iter().find(|rule| matches(&rule.when, fact))
}

fn reason(code: &str, outcome: Outcome, message: String) -> DecisionReason {
    DecisionReason {
        code: code.to_owned(),
        outcome,
        message,
        alternative: None,
        rule: None,
    }
}

fn capitalized(text: &str) -> String {
    let mut chars = text.chars();
    chars.next().map_or_else(String::new, |first| {
        first.to_uppercase().chain(chars).collect()
    })
}

/// Why one fact leads to `outcome`, for the tenant: what the part of the change does and what
/// happens to it, without the rule's id (`rule` carries it) or the provider's name (Studio's
/// sentence around it names the host).
fn fact_reason(
    fact: &Fact,
    decided: &FactDecision,
    titles: &BTreeMap<String, String>,
    slots: &BTreeMap<String, String>,
) -> DecisionReason {
    let what = capitalized(&tenant_clause(fact, titles, slots));
    let verb = match decided.outcome {
        Outcome::Deny => "this can\u{2019}t be published",
        Outcome::Review | Outcome::Permit => "this needs a review before it goes live",
    };
    let (code, message) = match (&decided.floor, &decided.rule) {
        // A panel on a page of the app: one plain line, whichever floor or default reviews it.
        (floor, None) if is_panel(fact) && decided.outcome != Outcome::Deny => (
            floor
                .as_ref()
                .map_or_else(|| "default".to_owned(), |floor| format!("floor.{floor}")),
            format!("{what}: this kind of change is reviewed before it goes live."),
        ),
        (Some(floor), _) => {
            let why = match floor.as_str() {
                "guard" => "checks on the app's own actions are always reviewed",
                "schema.breaking" => "saved records could not follow the change",
                "unclassified" => "it could not be classified automatically",
                _ => "this kind of change is always reviewed",
            };
            (
                format!("floor.{floor}"),
                format!("{what}: {verb}, because {why}."),
            )
        }
        (None, Some(_)) => ("rule".to_owned(), format!("{what}: {verb}.")),
        (None, None) => (
            "default".to_owned(),
            format!(
                "{what}: {verb}, because no rule {} this kind of change.",
                if decided.outcome == Outcome::Deny {
                    "allows"
                } else {
                    "lets it go live right away for"
                }
            ),
        ),
    };
    DecisionReason {
        code,
        outcome: decided.outcome,
        message,
        alternative: alternative(fact),
        rule: decided.rule.clone().filter(|_| decided.floor.is_none()),
    }
}

/// Evaluates `policy` over `facts` (plan §6.3): first matching rule per fact, the default for
/// the rest, the strictest outcome across facts, then floors, caps, tenant scope and the
/// automatic publication rate, which can only make it stricter.
#[must_use]
pub fn evaluate_policy(
    policy: &PublishPolicy,
    facts: &ChangeFacts,
    inputs: &PolicyInputs,
) -> PolicyDecision {
    let floors = policy.floors.at_least_mandatory();
    let titles = page_titles(&facts.facts);
    let mut decided = Vec::with_capacity(facts.facts.len());
    let mut reasons = Vec::new();
    let mut rules: Vec<String> = Vec::new();
    let mut outcome = Outcome::Permit;
    let mut changes = 0_usize;

    for fact in &facts.facts {
        let summary = describe_in(fact, &inputs.slots);
        if let Fact::Limits { pages, collections } = fact {
            let pages = pages.saturating_add(inputs.other_pages);
            let collections = collections.saturating_add(inputs.other_collections);
            let over = pages > policy.limits.pages_per_tenant
                || collections > policy.limits.collections_per_tenant;
            let fact_outcome = if over {
                floors.limits_exceeded
            } else {
                Outcome::Permit
            };
            if over {
                let mut limit = reason(
                    "limits.exceeded",
                    fact_outcome,
                    format!(
                        "Your organization would have {}, over the limits of {}.",
                        totals(pages, collections),
                        totals(
                            policy.limits.pages_per_tenant,
                            policy.limits.collections_per_tenant
                        )
                    ),
                );
                limit.alternative =
                    Some("Remove a page or a collection, or ask for a higher limit.".to_owned());
                reasons.push(limit);
            }
            outcome = outcome.max(fact_outcome);
            decided.push(FactDecision {
                fact: fact.kind().to_owned(),
                subject: fact.subject(),
                summary: format!("{} in all", totals(pages, collections)),
                outcome: fact_outcome,
                rule: None,
                floor: over.then(|| "limits.exceeded".to_owned()),
            });
            continue;
        }
        changes += 1;
        let rule = first_match(&policy.rules, fact);
        let by_rule = rule.map_or(policy.default, |rule| rule.then);
        if let Some(rule) = rule
            && !rules.contains(&rule.id)
        {
            rules.push(rule.id.clone());
        }
        let floor = floor_of(fact, floors).filter(|(_, floor)| *floor > by_rule);
        let fact_outcome = floor.map_or(by_rule, |(_, floor)| floor);
        outcome = outcome.max(fact_outcome);
        decided.push(FactDecision {
            fact: fact.kind().to_owned(),
            subject: fact.subject(),
            summary,
            outcome: fact_outcome,
            rule: rule.map(|rule| rule.id.clone()),
            floor: floor.map(|(name, _)| name.to_owned()),
        });
    }

    if changes == 0 {
        outcome = outcome.max(policy.default);
        if policy.default > Outcome::Permit {
            reasons.push(reason(
                "no.facts",
                policy.default,
                "Nothing in this change matches a rule of the publish policy, so its default applies.".to_owned(),
            ));
        }
    }
    if inputs.guarded && floors.guard > outcome {
        outcome = floors.guard;
        reasons.push(reason(
            "floor.guard",
            floors.guard,
            "The change carries a check on the app's own actions, and checks are always reviewed."
                .to_owned(),
        ));
    }
    let mut fact_reasons: Vec<DecisionReason> = facts
        .facts
        .iter()
        .zip(&decided)
        .filter(|(fact, decided)| {
            !matches!(fact, Fact::Limits { .. }) && decided.outcome > Outcome::Permit
        })
        .map(|(fact, decided)| fact_reason(fact, decided, &titles, &inputs.slots))
        .collect();
    fact_reasons.dedup_by(|a, b| a.message == b.message);
    reasons.splice(0..0, fact_reasons);

    if outcome == Outcome::Permit {
        if !policy.tenants.auto_publish.admits(&inputs.tenant) {
            outcome = Outcome::Review;
            reasons.push(reason(
                "tenant.scope",
                Outcome::Review,
                "Every change from your organization is reviewed before it goes live.".to_owned(),
            ));
        } else if inputs.auto_publishes_last_hour >= policy.limits.auto_publishes_per_hour {
            outcome = Outcome::Review;
            reasons.push(reason(
                "rate.limit",
                Outcome::Review,
                format!(
                    "Your organization published {} changes automatically in the last hour, the most the publish policy allows; the rest are reviewed before they go live.",
                    inputs.auto_publishes_last_hour
                ),
            ));
        }
    }
    rules.sort_by_key(|id| policy.rules.iter().position(|rule| &rule.id == id));
    // Only the reasons that lead to the final outcome explain it.
    reasons.retain(|reason| reason.outcome == outcome);
    PolicyDecision {
        outcome,
        facts: decided,
        rules,
        reasons,
    }
}
