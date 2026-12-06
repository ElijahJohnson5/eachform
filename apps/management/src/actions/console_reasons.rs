//! Why the publish policy reached its outcome, in parts the Console phrases for the provider.
//! The evaluator's own reasons are written for the tenant ("this needs a review before it goes
//! live"); these lines carry what decided each part (a rule, a floor, the default, or a condition such
//! as the tenant scope) so the provider reads "your rule … sent it to review".

use eachform_protocol::PolicyDecision;
use serde::Serialize;

/// One reason for the outcome.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ReasonLine {
    /// `fact` for a part of the change (decided by `rule`, `floor`, or the default when both
    /// are absent); otherwise the evaluator's reason code: `tenant.scope`, `rate.limit`,
    /// `no.facts`, `floor.guard`, `facts.unavailable`.
    pub code: String,
    /// The part of the change, in the evaluator's words ("adds a check on order.complete"), or
    /// for `facts.unavailable` why no facts could be derived (a code).
    pub summary: Option<String>,
    pub rule: Option<String>,
    pub floor: Option<String>,
    /// The evaluator's sentence for the reason (written for the tenant), when it isn't a part.
    pub message: Option<String>,
}

/// The reasons for `decision`'s outcome; empty when it published (its rules say why).
pub fn lines(decision: &PolicyDecision, facts_error: Option<&str>) -> Vec<ReasonLine> {
    if decision.outcome == eachform_protocol::Outcome::Permit {
        return Vec::new();
    }
    let mut out: Vec<ReasonLine> = decision
        .facts
        .iter()
        .filter(|fact| fact.outcome == decision.outcome)
        .map(|fact| ReasonLine {
            code: "fact".to_owned(),
            summary: Some(fact.summary.clone()),
            rule: fact.rule.clone(),
            floor: fact.floor.clone(),
            message: None,
        })
        .collect();
    let guard_fact = decision.facts.iter().any(|fact| fact.floor.as_deref() == Some("guard"));
    for reason in &decision.reasons {
        let told_by_a_part = matches!(reason.code.as_str(), "rule" | "default" | "limits.exceeded")
            || (reason.code.starts_with("floor.") && (reason.code != "floor.guard" || guard_fact));
        if told_by_a_part {
            continue;
        }
        out.push(ReasonLine {
            code: reason.code.clone(),
            summary: (reason.code == "facts.unavailable")
                .then(|| facts_error.map(str::to_owned))
                .flatten(),
            rule: None,
            floor: None,
            message: Some(reason.message.clone()),
        });
    }
    out
}
