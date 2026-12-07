//! `console:setup`'s publish policy for the Console's environment (plan §3, D5): the
//! **Recommended** preset, so a tenant's new page with its own records goes live on its own while
//! the guard on approval waits for Eachform's review.
//!
//! - **What it sets**: `recommended` with no action switched on for use without review, so a page
//!   using `features.addNote` (D5) is reviewed, and the mandatory floors (guards, region
//!   replacements and anything unclassified are reviewed).
//! - **When**: only while the environment still runs the review-everything revision it was
//!   created with (no person authored it), or none. Setting it is an approval decision in
//!   advance, made through the Console's own action as the owner (authorized and audited).
//! - **Never loosening**: once anyone has saved another policy (an operator tightened it, or
//!   switched something on), setup leaves it and says so. Running setup again changes nothing.

use eachform_protocol::{publish_policy_digest, recommended_policy};
use serde_json::{Value, json};

use crate::actions::access::{Member, Trace};
use crate::actions::publish_policies;
use crate::config::console_features::ConsoleFeatures;
use crate::models::Environment;
use crate::support::errors::RegistryError;

/// What happened to the environment's policy, for `console:setup`'s result.
pub async fn recommend(
    member: &Member,
    trace: &Trace,
    config: &ConsoleFeatures,
    environment: &Environment,
) -> laravel::Result<Value> {
    let wanted = recommended_policy(Vec::new());
    let digest = publish_policy_digest(&wanted).map_err(|error| RegistryError::conflict(error.to_string()))?;
    let current = publish_policies::current(environment).await?;
    let untouched = current
        .revision
        .as_ref()
        .is_none_or(|revision| revision.authored_by.is_none());
    if current.digest == digest || !untouched {
        let set_by_someone = current.digest != digest;
        return Ok(json!({
            "preset": current.policy.preset.as_str(),
            "revision": current.revision.as_ref().map(|revision| revision.revision),
            "set": false,
            "leftAlone": set_by_someone,
        }));
    }
    let bytes = serde_json::to_vec(&wanted)?;
    let (revision, _) = publish_policies::put(member, trace, &config.app_id, &config.environment, &bytes).await?;
    Ok(json!({
        "preset": revision.preset,
        "revision": revision.revision,
        "set": true,
        "leftAlone": false,
    }))
}

/// The line `console:setup` prints about the policy.
pub fn describe(policy: &Value) -> String {
    let preset = policy["preset"].as_str().unwrap_or_default();
    let revision = policy["revision"].as_i64().unwrap_or_default();
    if policy["leftAlone"] == true {
        format!(
            "Publish policy: left at `{preset}` (revision {revision}): someone saved it after setup, and setup never changes a policy a person chose. The plan's story needs `recommended` with guards reviewed."
        )
    } else if policy["set"] == true {
        format!(
            "Publish policy: `{preset}` (revision {revision}), set now: new pages and their own records go live on their own; guards and features.addNote wait for review."
        )
    } else {
        format!("Publish policy: `{preset}` (revision {revision}), kept.")
    }
}
