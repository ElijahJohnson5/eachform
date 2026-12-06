//! Publish policy (ADR-0027): the evaluator over the change facts of the adaptive experience
//! plan's §6.3 worked example and change table (`protocol/fixtures/valid/change-facts/`), the
//! presets, floors that no document can loosen, caps, the automatic publication rate and tenant
//! scope.

#![allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)]

use std::path::PathBuf;

use eachform_protocol::{
    AutoPublish, CapabilityUse, ChangeFacts, Document, Fact, GuardChange, MANDATORY_FLOORS,
    Outcome, PolicyDecision, PolicyInputs, PolicyMatch, PolicyRule, PublishPolicy, Stage, decode,
    evaluate_policy, open_policy, parse_document, policy_preset, publish_policy_digest,
    recommended_policy, review_everything_policy, validate_value,
};
use serde_json::{Value, json};

fn dir() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../protocol/fixtures")
}

fn read(path: &str) -> Vec<u8> {
    std::fs::read(dir().join(path)).unwrap_or_else(|err| panic!("{path}: {err}"))
}

fn facts(name: &str) -> ChangeFacts {
    decode(&read(&format!("valid/change-facts/{name}.json"))).unwrap()
}

fn inputs() -> PolicyInputs {
    PolicyInputs {
        tenant: "tenant-a".to_owned(),
        other_pages: 0,
        other_collections: 0,
        auto_publishes_last_hour: 0,
        guarded: false,
        slots: std::collections::BTreeMap::new(),
    }
}

fn recommended() -> PublishPolicy {
    recommended_policy(Vec::new())
}

fn with_internal_note() -> PublishPolicy {
    recommended_policy(vec!["jobs.addInternalNote".to_owned()])
}

fn decide(policy: &PublishPolicy, name: &str) -> PolicyDecision {
    evaluate_policy(policy, &facts(name), &inputs())
}

/// `(kind, subject, outcome, rule)` of every fact.
fn table(decision: &PolicyDecision) -> Vec<(String, String, Outcome, Option<String>)> {
    decision
        .facts
        .iter()
        .map(|fact| {
            (
                fact.fact.clone(),
                fact.subject.clone(),
                fact.outcome,
                fact.rule.clone(),
            )
        })
        .collect()
}

#[test]
fn the_presets_are_valid_documents_and_recommended_is_the_plans() {
    for name in ["review-everything", "recommended", "open"] {
        let policy = policy_preset(name).unwrap();
        let value = serde_json::to_value(&policy).unwrap();
        validate_value(Document::PublishPolicy, &value)
            .unwrap_or_else(|err| panic!("{name}: {err}"));
        assert_eq!(value["preset"], json!(name));
        assert_eq!(value["preview"], json!({ "data": "live-read-only" }));
    }
    assert!(policy_preset("lenient").is_none());
    // The plan's §6.3 JSON (fixture) is the preset with jobs.addInternalNote switched on.
    let plan: PublishPolicy = decode(&read("valid/publish-policy/recommended.json")).unwrap();
    let mut preset = with_internal_note();
    preset.preview = None;
    assert_eq!(plan, preset);
    assert_eq!(
        publish_policy_digest(&review_everything_policy()).unwrap(),
        publish_policy_digest(&review_everything_policy()).unwrap()
    );
}

#[test]
fn danas_blank_equipment_feature_is_permitted_by_the_recommended_preset() {
    let decision = decide(&recommended(), "first-publish");
    assert_eq!(decision.outcome, Outcome::Permit, "{decision:#?}");
    assert!(decision.reasons.is_empty());
    let rule = |id: &str| Some(id.to_owned());
    let pages = [
        "equipment",
        "equipment-attention",
        "equipment-edit",
        "job-equipment",
    ];
    let mut expected = vec![(
        "feature.added".to_owned(),
        "equipment-management".to_owned(),
        Outcome::Permit,
        rule("new-features-and-pages"),
    )];
    for page in pages {
        expected.push((
            "page.added".into(),
            page.into(),
            Outcome::Permit,
            rule("new-features-and-pages"),
        ));
    }
    for page in pages {
        expected.push((
            "audience.initial".into(),
            page.into(),
            Outcome::Permit,
            rule("audience-within-surface"),
        ));
    }
    for page in ["equipment", "equipment-attention"] {
        expected.push((
            "presentation".into(),
            page.into(),
            Outcome::Permit,
            rule("presentation"),
        ));
    }
    expected.push((
        "collection.added".into(),
        "equipment".into(),
        Outcome::Permit,
        rule("own-data"),
    ));
    expected.push((
        "records.operations".into(),
        "equipment".into(),
        Outcome::Permit,
        rule("own-data"),
    ));
    expected.push((
        "resource.read".into(),
        "jobs.list".into(),
        Outcome::Permit,
        rule("authorable-reads"),
    ));
    expected.push(("limits".into(), String::new(), Outcome::Permit, None));
    assert_eq!(table(&decision), expected);
    assert_eq!(
        decision.rules,
        [
            "new-features-and-pages",
            "audience-within-surface",
            "presentation",
            "own-data",
            "authorable-reads"
        ]
    );
    let limits = decision.facts.last().unwrap();
    assert_eq!(limits.summary, "4 pages and 1 collection in all");
}

#[test]
fn every_row_of_the_change_table_decides_as_the_plan_says() {
    let policy = recommended();
    // Rename "Serial" and move it first: presentation.
    let renamed = decide(&policy, "rename-serial");
    assert_eq!(renamed.outcome, Outcome::Permit);
    assert!(
        renamed
            .facts
            .iter()
            .all(|fact| fact.fact == "limits" || fact.rule.as_deref() == Some("presentation"))
    );
    // An optional "Purchase date": schema.additive.
    let additive = decide(&policy, "purchase-date");
    assert_eq!(additive.outcome, Outcome::Permit);
    assert_eq!(additive.rules, ["own-data"]);
    // An internal note: review until the provider switches the action on, then permit.
    let note = decide(&policy, "internal-note");
    assert_eq!(note.outcome, Outcome::Review);
    assert_eq!(note.reasons[0].code, "default");
    let note = decide(&with_internal_note(), "internal-note");
    assert_eq!(note.outcome, Outcome::Permit);
    assert_eq!(note.rules, ["no-review-actions"]);
    // Record an inspection: the default (review), even with the internal note switched on.
    let inspection = decide(&with_internal_note(), "record-inspection");
    assert_eq!(inspection.outcome, Outcome::Review);
    assert!(inspection.rules.is_empty());
    let reason = &inspection.reasons[0];
    assert_eq!(
        (reason.code.as_str(), reason.outcome),
        ("default", Outcome::Review)
    );
    // In the tenant's words: what the action does, never its id, a rule id or "your provider".
    assert!(
        reason
            .message
            .starts_with("Uses the action \u{201c}Records an installation inspection"),
        "{}",
        reason.message
    );
    assert!(
        reason.message.ends_with(
            ": this needs a review before it goes live, because no rule lets it go live right away for this kind of change."
        ),
        "{}",
        reason.message
    );
    // Technicians on the Equipment page: outside the custom.page surface, review.
    let technicians = decide(&policy, "technician-audience");
    assert_eq!(technicians.outcome, Outcome::Review);
    assert_eq!(technicians.rules, ["audience-outside-surface"]);
    let reason = &technicians.reasons[0];
    assert_eq!(reason.rule.as_deref(), Some("audience-outside-surface"));
    assert!(
        !reason.message.contains("audience-outside-surface")
            && !reason.message.contains("provider"),
        "{}",
        reason.message
    );
    assert_eq!(
        reason.alternative.as_deref(),
        Some(
            "Keep the page to supervisor and admin, which this kind of page is meant for, to publish without review."
        )
    );
    // "Serial" required on a collection with records: schema.breaking, deny, "make it optional".
    let required = decide(&policy, "required-notes");
    assert_eq!(required.outcome, Outcome::Deny);
    let reason = &required.reasons[0];
    assert_eq!(reason.code, "floor.schema.breaking");
    assert_eq!(
        reason.alternative.as_deref(),
        Some("Make notes optional, or remove it.")
    );
    assert_eq!(
        reason.message,
        "Makes notes required on equipment records that are already saved: this can\u{2019}t be published, because saved records could not follow the change."
    );
}

#[test]
fn a_restore_is_evaluated_like_a_publish_and_a_schema_change_back_is_denied() {
    let restore = decide(&open_policy(), "restore-before-purchase-date");
    assert_eq!(restore.outcome, Outcome::Deny);
    assert_eq!(restore.reasons[0].code, "floor.schema.breaking");
    assert!(
        restore.reasons[0]
            .alternative
            .as_deref()
            .unwrap()
            .starts_with("Keep the current revision")
    );
}

#[test]
fn unmatched_facts_take_the_default() {
    assert_eq!(
        decide(&review_everything_policy(), "rename-serial").outcome,
        Outcome::Review
    );
    assert_eq!(
        decide(&review_everything_policy(), "first-publish").outcome,
        Outcome::Review
    );
    assert_eq!(
        decide(&open_policy(), "record-inspection").outcome,
        Outcome::Permit
    );
    assert_eq!(
        decide(&open_policy(), "technician-audience").outcome,
        Outcome::Permit
    );
    let mut deny_default = recommended();
    deny_default.default = Outcome::Deny;
    let decision = decide(&deny_default, "record-inspection");
    assert_eq!(decision.outcome, Outcome::Deny);
    assert_eq!(decision.facts[0].rule, None);
    // A change with no fact but `limits` takes the default, too.
    let mut nothing = facts("rename-serial");
    nothing
        .facts
        .retain(|fact| matches!(fact, Fact::Limits { .. }));
    assert_eq!(
        evaluate_policy(&recommended(), &nothing, &inputs()).outcome,
        Outcome::Review
    );
    assert_eq!(
        evaluate_policy(&open_policy(), &nothing, &inputs()).outcome,
        Outcome::Permit
    );
}

fn guard_and_unclassified() -> ChangeFacts {
    let mut changed = facts("rename-serial");
    changed.facts.insert(
        0,
        Fact::GuardAdded(GuardChange {
            hook: "job.beforeComplete".to_owned(),
            before: None,
            after: Some(
                "sha256:1111111111111111111111111111111111111111111111111111111111111111"
                    .to_owned(),
            ),
        }),
    );
    changed.facts.insert(
        0,
        Fact::Unclassified {
            reason: "slot.ui".to_owned(),
            subject: "job.details.sidebar".to_owned(),
            page: None,
        },
    );
    changed
}

/// A policy whose rules (and, bypassing the schema, floors) try to permit everything.
fn loosened() -> PublishPolicy {
    let mut policy = open_policy();
    policy.floors.guard = Outcome::Permit;
    policy.floors.unclassified = Outcome::Permit;
    policy.floors.schema_breaking = Outcome::Permit;
    policy.floors.limits_exceeded = Outcome::Permit;
    policy.rules.push(PolicyRule {
        id: "everything".to_owned(),
        description: None,
        when: PolicyMatch {
            fact: eachform_protocol::FactKinds::Many(
                ["guard.added", "unclassified", "schema.breaking"]
                    .map(str::to_owned)
                    .to_vec(),
            ),
            within_surface: None,
            surface: None,
            action: None,
            resource: None,
            hook: None,
            reason: None,
        },
        then: Outcome::Permit,
    });
    policy
}

#[test]
fn floors_cannot_be_loosened_by_rules_or_by_the_document() {
    let policy = loosened();
    let decision = evaluate_policy(&policy, &guard_and_unclassified(), &inputs());
    assert_eq!(decision.outcome, Outcome::Review);
    let floors: Vec<_> = decision
        .facts
        .iter()
        .filter_map(|fact| fact.floor.clone())
        .collect();
    assert_eq!(floors, ["unclassified", "guard"]);
    assert_eq!(decide(&policy, "required-notes").outcome, Outcome::Deny);
    let mut big = inputs();
    big.other_pages = 100;
    assert_eq!(
        evaluate_policy(&policy, &facts("rename-serial"), &big).outcome,
        Outcome::Deny
    );
    // Such a document is refused before it is ever stored.
    let value = serde_json::to_value(&policy).unwrap();
    let error = validate_value(Document::PublishPolicy, &value).unwrap_err();
    assert_eq!(error.stage(), Stage::Schema, "{error}");
    let mut stricter = open_policy();
    stricter.floors.guard = Outcome::Deny;
    validate_value(
        Document::PublishPolicy,
        &serde_json::to_value(&stricter).unwrap(),
    )
    .unwrap();
    assert_eq!(
        evaluate_policy(&stricter, &guard_and_unclassified(), &inputs()).outcome,
        Outcome::Deny
    );
    assert_eq!(MANDATORY_FLOORS.schema_breaking, Outcome::Deny);
}

#[test]
fn a_guard_bearing_revision_is_never_permitted_even_without_guard_facts() {
    let mut guarded = inputs();
    guarded.guarded = true;
    let decision = evaluate_policy(&open_policy(), &facts("rename-serial"), &guarded);
    assert_eq!(decision.outcome, Outcome::Review);
    assert_eq!(decision.reasons[0].code, "floor.guard");
    let decision = evaluate_policy(&loosened(), &facts("first-publish"), &guarded);
    assert_eq!(decision.outcome, Outcome::Review);
}

#[test]
fn caps_count_the_tenants_other_features() {
    let mut near = inputs();
    near.other_pages = 26;
    assert_eq!(
        evaluate_policy(&recommended(), &facts("first-publish"), &near).outcome,
        Outcome::Permit
    );
    near.other_pages = 27;
    let decision = evaluate_policy(&recommended(), &facts("first-publish"), &near);
    assert_eq!(decision.outcome, Outcome::Deny);
    let reason = &decision.reasons[0];
    assert_eq!(reason.code, "limits.exceeded");
    assert_eq!(
        reason.message,
        "Your organization would have 31 pages and 1 collection, over the limits of 30 pages and 20 collections."
    );
    assert!(reason.alternative.is_some());
    let mut collections = inputs();
    collections.other_collections = 20;
    assert_eq!(
        evaluate_policy(&recommended(), &facts("first-publish"), &collections).outcome,
        Outcome::Deny
    );
}

#[test]
fn the_automatic_publication_rate_sends_the_rest_to_review() {
    let mut busy = inputs();
    busy.auto_publishes_last_hour = 19;
    assert_eq!(
        evaluate_policy(&recommended(), &facts("rename-serial"), &busy).outcome,
        Outcome::Permit
    );
    busy.auto_publishes_last_hour = 20;
    let decision = evaluate_policy(&recommended(), &facts("rename-serial"), &busy);
    assert_eq!(decision.outcome, Outcome::Review);
    assert_eq!(decision.reasons[0].code, "rate.limit");
    // A change that needs review anyway explains itself, not the rate.
    let decision = evaluate_policy(&recommended(), &facts("record-inspection"), &busy);
    assert_eq!(decision.reasons[0].code, "default");
}

#[test]
fn tenant_scope_limits_who_is_permitted_automatically() {
    let mut only = recommended();
    only.tenants.auto_publish = AutoPublish::Only {
        only: vec!["tenant-b".to_owned()],
    };
    let decision = decide(&only, "rename-serial");
    assert_eq!(decision.outcome, Outcome::Review);
    assert_eq!(decision.reasons[0].code, "tenant.scope");
    let mut except = recommended();
    except.tenants.auto_publish = AutoPublish::Except {
        except: vec!["tenant-b".to_owned()],
    };
    assert_eq!(decide(&except, "rename-serial").outcome, Outcome::Permit);
    except.tenants.auto_publish = AutoPublish::Except {
        except: vec!["tenant-a".to_owned()],
    };
    assert_eq!(decide(&except, "rename-serial").outcome, Outcome::Review);
}

#[test]
fn matchers_narrow_rules_by_action_resource_hook_reason_and_surface() {
    let mut policy = recommended();
    policy.rules.insert(
        0,
        serde_json::from_value(json!({
            "id": "no-job-reads",
            "when": { "fact": "resource.read", "resource": ["jobs.list"] },
            "then": "deny"
        }))
        .unwrap(),
    );
    let decision = decide(&policy, "first-publish");
    assert_eq!(decision.outcome, Outcome::Deny);
    assert_eq!(decision.reasons[0].rule.as_deref(), Some("no-job-reads"));
    let mut surfaces = recommended();
    surfaces.rules.insert(
        0,
        serde_json::from_value(json!({
            "id": "job-pages-reviewed",
            "when": { "fact": ["page.added"], "surface": ["job.page"] },
            "then": "review"
        }))
        .unwrap(),
    );
    assert_eq!(decide(&surfaces, "first-publish").outcome, Outcome::Permit);
    let mut hooks = open_policy();
    hooks.floors.guard = Outcome::Review;
    hooks.rules.push(
        serde_json::from_value(json!({
            "id": "no-completion-checks",
            "when": { "fact": ["guard.added", "guard.changed"], "hook": ["job.beforeComplete"] },
            "then": "deny"
        }))
        .unwrap(),
    );
    hooks.rules.push(
        serde_json::from_value(json!({
            "id": "slot-ui-is-fine",
            "when": { "fact": "unclassified", "reason": ["slot.ui"] },
            "then": "permit"
        }))
        .unwrap(),
    );
    let decision = evaluate_policy(&hooks, &guard_and_unclassified(), &inputs());
    assert_eq!(decision.outcome, Outcome::Deny);
    assert_eq!(decision.rules, ["no-completion-checks", "slot-ui-is-fine"]);
    // The unclassified fact still takes its floor (review), whatever the rule says.
    assert_eq!(decision.facts[0].outcome, Outcome::Review);
    assert_eq!(decision.facts[0].floor.as_deref(), Some("unclassified"));
    // An empty action list (the preset, before any switch is on) matches nothing.
    let empty: PolicyMatch =
        serde_json::from_value(json!({ "fact": "action.use", "action": [] })).unwrap();
    let fact = Fact::ActionUse(CapabilityUse {
        name: "jobs.addInternalNote".to_owned(),
        description: String::new(),
        pages: Vec::new(),
    });
    assert!(!eachform_protocol::matches(&empty, &fact));
}

#[test]
fn evaluation_is_deterministic_and_round_trips() {
    let one = decide(&recommended(), "technician-audience");
    let two = decide(&recommended(), "technician-audience");
    assert_eq!(one, two);
    let value: Value = serde_json::to_value(&one).unwrap();
    let back: PolicyDecision = serde_json::from_value(value).unwrap();
    assert_eq!(back, one);
}

#[test]
fn documents_are_checked_at_every_stage() {
    let custom = read("valid/publish-policy/custom-only-tenants.json");
    parse_document(Document::PublishPolicy, &custom).unwrap();
    let duplicate = read("invalid/publish-policy/duplicate-rule-id.json");
    assert_eq!(
        parse_document(Document::PublishPolicy, &duplicate)
            .unwrap_err()
            .stage(),
        Stage::Semantic
    );
    let loosened = read("invalid/publish-policy/loosened-guard-floor.json");
    assert_eq!(
        parse_document(Document::PublishPolicy, &loosened)
            .unwrap_err()
            .stage(),
        Stage::Schema
    );
}

/// ADR-0040: a panel added to a slot is one plain reason, naming the place as the contract's
/// slot description says (carried in the inputs, so a replay reads the same), never the slot id.
#[test]
fn a_panel_reads_as_one_line_about_the_place() {
    let mut changed = facts("rename-serial");
    changed.facts.insert(
        0,
        Fact::Unclassified {
            reason: "panel.added".to_owned(),
            subject: "job.details.sidebar".to_owned(),
            page: None,
        },
    );
    let mut described = inputs();
    described.slots.insert(
        "job.details.sidebar".to_owned(),
        "Sidebar of the job details page. The context is a hint; the job is re-resolved."
            .to_owned(),
    );
    let decision = evaluate_policy(&recommended(), &changed, &described);
    assert_eq!(decision.outcome, Outcome::Review);
    let panel: Vec<&str> = decision
        .reasons
        .iter()
        .filter(|reason| reason.message.contains("panel"))
        .map(|reason| reason.message.as_str())
        .collect();
    assert_eq!(
        panel,
        vec![
            "Adds a panel to the sidebar of the job details page: this kind of change is reviewed before it goes live."
        ]
    );
    assert!(
        decision
            .reasons
            .iter()
            .all(|reason| !reason.message.contains("job.details"))
    );
    // Without the contract's words (an older decision), it still reads, by the slot's name.
    let bare = evaluate_policy(&recommended(), &changed, &inputs());
    assert!(bare.reasons.iter().any(|reason| {
        reason
            .message
            .starts_with("Adds a panel to job.details.sidebar:")
    }));
}
