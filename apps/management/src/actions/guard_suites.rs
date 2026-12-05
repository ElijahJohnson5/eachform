//! Provider suites (ADR-0026): the behavioural tests a provider owns for one hook of a feature.
//! Every build of the feature runs the current revision of each suite on its artifact
//! (`build-lease.suites`), and approving a guard-bearing artifact needs that evidence to pass
//! ([`guard_evidence`](super::guard_evidence)). Author acceptance cases (`tests/acceptance.json`)
//! are part of the source and never count as a suite.
//!
//! A suite is an acceptance fixture document of guard cases for one hook. Pushing a document
//! that differs from the current revision appends the next revision; pushing the current one
//! again returns it. Suites are append-only.

use eachform_protocol::ProviderSuite;
use laravel::db;
use laravel::model::create;
use laravel::str::Uuid;
use serde::Serialize;
use serde_json::{Map, Value, json};

use crate::actions::access::{Member, Trace};
use crate::actions::audit;
use crate::models::{Ability, Feature, GuardSuite};
use crate::support::errors::{OrNotFound, RegistryError};
use crate::support::{blobs, digest, json};

/// Largest canonical fixture document of one suite (the lease carries up to four).
pub const MAX_SUITE_BYTES: usize = 64 * 1024;
/// The request body: the document and a little JSON around it.
pub const MAX_BODY_BYTES: usize = MAX_SUITE_BYTES + 1024;
/// At most this many cases per suite (the build worker's fixture limit).
pub const MAX_CASES: usize = 100;
/// The lease carries at most this many suites (one per guarded hook).
pub const MAX_LEASED: usize = 4;

/// What a provider sees of a suite.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SuiteView {
    pub id: Uuid,
    pub app: String,
    pub feature: String,
    pub hook: String,
    pub revision: i64,
    pub digest: String,
    pub cases: i32,
    pub created_at: laravel::time::Timestamp,
}

pub fn view(app: &str, suite: &GuardSuite) -> SuiteView {
    SuiteView {
        id: suite.id,
        app: app.to_owned(),
        feature: suite.feature.clone(),
        hook: suite.hook.clone(),
        revision: suite.revision,
        digest: suite.digest.clone(),
        cases: suite.case_count,
        created_at: suite.created_at,
    }
}

/// Records `fixtures` as the feature's suite for its hook; `(suite, created)`.
pub async fn push(
    member: &Member,
    trace: &Trace,
    app: &str,
    feature: &str,
    fixtures: Value,
) -> laravel::Result<(GuardSuite, bool)> {
    member.authorize(Ability::Approve)?;
    if !Feature::is_valid_slug(feature) {
        return Err(RegistryError::invalid("Invalid feature slug."));
    }
    let application = member.application(app).await?;
    let checked = check(&fixtures)?;
    let canonical = digest::canonical(&fixtures)?;
    if canonical.len() > MAX_SUITE_BYTES {
        return Err(RegistryError::TooLarge(format!(
            "A suite is limited to {MAX_SUITE_BYTES} bytes of canonical JSON."
        ))
        .into());
    }
    let suite_digest = blobs::put(&canonical).await?;

    let (suite, created) = db::transaction(async |_| {
        let application_id = application.id;
        // One writer per application at a time: revisions are numbered without gaps.
        db::query!("SELECT id FROM applications WHERE id = {application_id} FOR UPDATE")
            .select_one()
            .await?;
        let latest = current(application.id, feature, &checked.hook).await?;
        if let Some(latest) = latest.filter(|latest| latest.digest == suite_digest) {
            return Ok((latest, false));
        }
        let revision = latest_revision(application.id, feature, &checked.hook).await? + 1;
        let suite = create!(GuardSuite {
            id: laravel::str::uuid7(),
            application_id: application.id,
            feature: feature,
            hook: checked.hook.as_str(),
            revision: revision,
            digest: suite_digest.as_str(),
            case_count: i32::try_from(checked.names.len())?,
            case_names: json!(checked.names),
            pushed_by: Some(member.user_id),
        })
        .await?;
        audit::record(
            &member.actor(),
            trace,
            audit::Change {
                action: "guard_suite.pushed",
                subject_type: "guard_suite",
                subject_id: suite.id.to_string(),
                organization_id: Some(member.organization_id),
                application_id: Some(application.id),
                current: Some(json!({
                    "feature": feature,
                    "hook": suite.hook,
                    "revision": suite.revision,
                    "digest": suite.digest,
                    "cases": suite.case_count,
                })),
                ..Default::default()
            },
        )
        .await?;
        Ok((suite, true))
    })
    .await?;
    Ok((suite, created))
}

/// The feature's current suites (highest revision per hook), by hook.
pub async fn list(member: &Member, app: &str, feature: &str) -> laravel::Result<Vec<GuardSuite>> {
    member.authorize(Ability::View)?;
    let application = member.application(app).await?;
    current_all(application.id, feature).await
}

/// The current suite of `hook`, if any.
pub async fn current(application_id: Uuid, feature: &str, hook: &str) -> laravel::Result<Option<GuardSuite>> {
    GuardSuite::query()
        .filter(
            GuardSuite::application_id.eq(application_id) & GuardSuite::feature.eq(feature) & GuardSuite::hook.eq(hook),
        )
        .order_by(GuardSuite::revision.desc())
        .first()
        .await
}

async fn latest_revision(application_id: Uuid, feature: &str, hook: &str) -> laravel::Result<i64> {
    Ok(current(application_id, feature, hook)
        .await?
        .map_or(0, |suite| suite.revision))
}

/// The current suite of every hook of the feature, sorted by hook.
pub async fn current_all(application_id: Uuid, feature: &str) -> laravel::Result<Vec<GuardSuite>> {
    let all = GuardSuite::query()
        .filter(GuardSuite::application_id.eq(application_id) & GuardSuite::feature.eq(feature))
        .order_by(GuardSuite::hook.asc())
        .order_by(GuardSuite::revision.desc())
        .get()
        .await?;
    let mut current: Vec<GuardSuite> = Vec::new();
    for suite in all {
        if current.last().is_none_or(|last| last.hook != suite.hook) {
            current.push(suite);
        }
    }
    Ok(current)
}

/// The suites a build of `feature` runs: the current revision of each hook (at most four).
pub async fn for_lease(application_id: Uuid, feature: &str) -> laravel::Result<Vec<ProviderSuite>> {
    let mut leased = Vec::new();
    for suite in current_all(application_id, feature).await?.into_iter().take(MAX_LEASED) {
        let Value::Object(fixtures) = blobs::get_json(&suite.digest).await? else {
            return Err(laravel::Error::msg(format!("suite {} is not an object", suite.id)));
        };
        leased.push(ProviderSuite {
            hook: suite.hook,
            revision: u32::try_from(suite.revision)?,
            digest: suite.digest,
            fixtures,
        });
    }
    Ok(leased)
}

/// A suite by id, for evidence.
pub async fn find(id: Uuid) -> laravel::Result<GuardSuite> {
    GuardSuite::find(id).await?.or_not_found()
}

/// What a valid suite document says: its hook and case names in order.
#[derive(Debug, PartialEq, Eq)]
pub struct Checked {
    pub hook: String,
    pub names: Vec<String>,
}

/// Checks the suite shape the build worker runs: `{ protocol: 1, guards: [...] }`, 1 to 100 guard
/// cases of one hook with unique names, no UI cases. The worker re-checks every case strictly.
pub fn check(fixtures: &Value) -> laravel::Result<Checked> {
    let invalid = |message: &str| Err(RegistryError::invalid(format!("Suite: {message}")));
    let Some(document) = fixtures.as_object() else {
        return invalid("a suite is a JSON object");
    };
    if let Some(key) = document
        .keys()
        .find(|key| !matches!(key.as_str(), "protocol" | "guards" | "ui"))
    {
        return invalid(&format!("unknown member `{key}`"));
    }
    if document.get("protocol") != Some(&json!(1)) {
        return invalid("`protocol` must be 1");
    }
    if document
        .get("ui")
        .and_then(Value::as_array)
        .is_some_and(|ui| !ui.is_empty())
    {
        return invalid("a provider suite has guard cases only");
    }
    let Some(cases) = document.get("guards").and_then(Value::as_array) else {
        return invalid("`guards` must be an array of cases");
    };
    if cases.is_empty() || cases.len() > MAX_CASES {
        return invalid(&format!("a suite has 1 to {MAX_CASES} cases"));
    }
    let mut hook: Option<&str> = None;
    let mut names: Vec<String> = Vec::new();
    for case in cases {
        let Some(case) = case.as_object() else {
            return invalid("every case is an object");
        };
        let name = case.get("name").and_then(Value::as_str).unwrap_or_default();
        if name.is_empty() || name.chars().count() > 128 {
            return invalid("case names are 1 to 128 characters");
        }
        if names.iter().any(|seen| seen == name) {
            return invalid(&format!("duplicate case name `{name}`"));
        }
        let case_hook = case.get("hook").and_then(Value::as_str).unwrap_or_default();
        if !is_hook_name(case_hook) {
            return invalid(&format!("case `{name}` needs a hook name"));
        }
        if hook.is_some_and(|hook| hook != case_hook) {
            return invalid("every case of a suite calls the same hook");
        }
        if !case.get("input").is_some_and(Value::is_object) || !expectation(case.get("expect")) {
            return invalid(&format!(
                "case `{name}` needs an `input` object and an `expect` decision"
            ));
        }
        hook = Some(case_hook);
        names.push(name.to_owned());
    }
    Ok(Checked {
        hook: hook.unwrap_or_default().to_owned(),
        names,
    })
}

fn expectation(expect: Option<&Value>) -> bool {
    expect
        .and_then(Value::as_object)
        .is_some_and(|expect: &Map<String, Value>| expect.get("allowed").is_some_and(Value::is_boolean))
}

/// `PrimitiveName`: two to eight dot-separated segments, the first lower-case alphanumeric, later
/// ones lowerCamelCase.
fn is_hook_name(name: &str) -> bool {
    let segments: Vec<&str> = name.split('.').collect();
    name.len() <= 128
        && (2..=8).contains(&segments.len())
        && segments.iter().enumerate().all(|(index, segment)| {
            segment.starts_with(|c: char| c.is_ascii_lowercase())
                && segment
                    .chars()
                    .all(|c| c.is_ascii_digit() || c.is_ascii_lowercase() || (index > 0 && c.is_ascii_uppercase()))
        })
}

/// The decoded body of `POST …/features/{feature}/suites`: the fixture document itself.
pub fn decode_body(bytes: &[u8]) -> laravel::Result<Value> {
    json::parse(bytes, MAX_BODY_BYTES)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn case(name: &str, hook: &str) -> Value {
        json!({ "name": name, "hook": hook, "input": {}, "expect": { "allowed": true } })
    }

    #[test]
    fn suites_have_guard_cases_of_one_hook() {
        let good =
            json!({ "protocol": 1, "guards": [case("a", "job.beforeComplete"), case("b", "job.beforeComplete")] });
        assert_eq!(
            check(&good).unwrap(),
            Checked {
                hook: "job.beforeComplete".into(),
                names: vec!["a".into(), "b".into()]
            }
        );
        for bad in [
            json!([]),
            json!({ "protocol": 2, "guards": [case("a", "job.beforeComplete")] }),
            json!({ "protocol": 1, "guards": [] }),
            json!({ "protocol": 1, "guards": [case("a", "job.beforeComplete"), case("a", "job.beforeComplete")] }),
            json!({ "protocol": 1, "guards": [case("a", "job.beforeComplete"), case("b", "job.beforeCancel")] }),
            json!({ "protocol": 1, "guards": [case("a", "Job")] }),
            json!({ "protocol": 1, "guards": [case("a", "job.beforeComplete")], "ui": [{}] }),
            json!({ "protocol": 1, "guards": [case("a", "job.beforeComplete")], "extra": 1 }),
            json!({ "protocol": 1, "guards": [{ "name": "a", "hook": "job.beforeComplete", "input": {} }] }),
        ] {
            assert!(check(&bad).is_err(), "{bad}");
        }
    }
}
