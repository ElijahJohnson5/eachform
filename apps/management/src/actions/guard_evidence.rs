//! Provider evidence (ADR-0026): what running the provider's suites on an artifact gave, and the
//! approval gate that needs it.
//!
//! A build runs the current suite of every hook the feature has a suite for on the artifact it
//! produced and reports the results (`build-report.evidence`). Completion records one evidence
//! row per suite run whose hook the artifact guards, with a canonical evidence document (a blob)
//! that ties the artifact digest, its manifest and contract digests, the suite revision and digest,
//! the build run and its report to the outcome. A run counts as passed only when it reported
//! exactly the suite's cases, in order, all passed: the build worker is trusted to run them as it
//! is trusted to run the author's acceptance cases, and a report that skips a case fails.
//!
//! [`require`] is the approval gate shared by provider release approval, publication approval
//! and therefore Studio: an artifact that guards a hook needs passing evidence of the current
//! suite of that hook, recorded for exactly this artifact, against the environment's active
//! contract. It runs only for an artifact that is not approved yet, so artifacts approved before
//! the gate existed keep their approval.

use std::collections::BTreeSet;

use eachform_protocol::{BlobRef, BuildReport, TestOutcome};
use laravel::model::create;
use laravel::str::Uuid;
use serde::Serialize;
use serde_json::{Value, json};

use crate::actions::build_descriptor::VerifiedArtifact;
use crate::actions::guard_suites;
use crate::models::{
    Artifact, BuildRun, ContractSnapshot, Environment, EvidenceOutcome, Feature, GuardEvidence, GuardSuite,
    HostApplication,
};
use crate::support::errors::{OrNotFound, Refusal};
use crate::support::{blobs, digest};

/// Failed case names quoted in a refusal.
const QUOTED_FAILURES: usize = 5;

/// One evidence row to record once the artifact exists, its document already stored.
pub(crate) struct Prepared {
    suite: GuardSuite,
    outcome: EvidenceOutcome,
    passed: i32,
    total: i32,
    failures: Vec<String>,
    contract_digest: String,
    manifest_digest: String,
    document_digest: String,
}

/// The evidence of a succeeded build's report, its documents stored. Entries for hooks the
/// artifact does not guard, or naming no suite revision of this feature, are ignored: they can
/// never count.
pub(crate) async fn prepare(
    run: &BuildRun,
    verified: &VerifiedArtifact,
    report: &BuildReport,
    report_ref: &BlobRef,
) -> laravel::Result<Vec<Prepared>> {
    if report.evidence.is_empty() {
        return Ok(Vec::new());
    }
    let application = HostApplication::find(run.application_id).await?.or_not_found()?;
    let feature = Feature::find(run.feature_id.or_not_found()?).await?.or_not_found()?;
    let guarded: BTreeSet<&str> = verified.manifest["logic"]
        .as_object()
        .into_iter()
        .flat_map(|logic| logic.keys().map(String::as_str))
        .collect();
    let descriptor = &verified.descriptor;
    let mut prepared: Vec<Prepared> = Vec::new();
    for entry in &report.evidence {
        if !guarded.contains(entry.hook.as_str()) {
            continue;
        }
        let suite = GuardSuite::query()
            .filter(
                GuardSuite::application_id.eq(application.id)
                    & GuardSuite::feature.eq(feature.slug.as_str())
                    & GuardSuite::hook.eq(entry.hook.as_str())
                    & GuardSuite::revision.eq(i64::from(entry.revision))
                    & GuardSuite::digest.eq(entry.digest.as_str()),
            )
            .first()
            .await?;
        let Some(suite) = suite else { continue };
        if prepared.iter().any(|seen| seen.suite.id == suite.id) {
            continue;
        }
        let expected: Vec<String> = serde_json::from_value(suite.case_names.clone())?;
        let reported: Vec<&str> = entry.tests.iter().map(|test| test.name.as_str()).collect();
        let mut failures: Vec<String> = entry
            .tests
            .iter()
            .filter(|test| test.outcome == TestOutcome::Failed)
            .map(|test| test.name.clone())
            .collect();
        failures.extend(
            expected
                .iter()
                .filter(|name| !reported.contains(&name.as_str()))
                .map(|name| format!("{name} (not run)")),
        );
        let exact = reported.iter().copied().eq(expected.iter().map(String::as_str));
        let passed = entry
            .tests
            .iter()
            .filter(|test| test.outcome == TestOutcome::Passed && expected.contains(&test.name))
            .count();
        let outcome = if exact && failures.is_empty() {
            EvidenceOutcome::Passed
        } else {
            EvidenceOutcome::Failed
        };
        let document = json!({
            "protocol": 1,
            "kind": "guard-evidence",
            "app": application.slug,
            "feature": feature.slug,
            "version": descriptor.version,
            "artifact": verified.digest,
            "manifest": descriptor.manifest.digest,
            "contract": descriptor.contract.digest,
            "hook": entry.hook,
            "suite": { "revision": suite.revision, "digest": suite.digest, "cases": suite.case_count },
            "build": { "buildRunId": run.id.to_string(), "report": report_ref.digest },
            "outcome": outcome,
            "passed": passed,
            "failures": failures,
        });
        let document_digest = blobs::put(&digest::canonical(&document)?).await?;
        prepared.push(Prepared {
            outcome,
            passed: i32::try_from(passed)?,
            total: suite.case_count,
            failures,
            contract_digest: descriptor.contract.digest.clone(),
            manifest_digest: descriptor.manifest.digest.clone(),
            document_digest,
            suite,
        });
    }
    Ok(prepared)
}

/// Records prepared evidence for the artifact `artifact_id` built by `run` (in its completion
/// transaction).
pub(crate) async fn insert(run: &BuildRun, artifact_id: Uuid, prepared: &[Prepared]) -> laravel::Result<()> {
    for evidence in prepared {
        create!(GuardEvidence {
            id: laravel::str::uuid7(),
            artifact_id: artifact_id,
            build_run_id: run.id,
            suite_id: evidence.suite.id,
            hook: evidence.suite.hook.as_str(),
            suite_revision: evidence.suite.revision,
            suite_digest: evidence.suite.digest.as_str(),
            contract_digest: evidence.contract_digest.as_str(),
            manifest_digest: evidence.manifest_digest.as_str(),
            outcome: evidence.outcome,
            passed: evidence.passed,
            total: evidence.total,
            failures: json!(&evidence.failures),
            document_digest: evidence.document_digest.as_str(),
        })
        .await?;
    }
    Ok(())
}

/// What a provider (and Studio) sees of one evidence row.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct EvidenceView {
    pub digest: String,
    pub hook: String,
    pub suite: Value,
    pub contract: String,
    pub outcome: EvidenceOutcome,
    pub passed: i32,
    pub total: i32,
    pub failures: Value,
}

pub fn view(evidence: &GuardEvidence) -> EvidenceView {
    EvidenceView {
        digest: evidence.document_digest.clone(),
        hook: evidence.hook.clone(),
        suite: json!({ "revision": evidence.suite_revision, "digest": evidence.suite_digest }),
        contract: evidence.contract_digest.clone(),
        outcome: evidence.outcome,
        passed: evidence.passed,
        total: evidence.total,
        failures: evidence.failures.clone(),
    }
}

/// The evidence recorded for an artifact, newest suite revision first per hook.
pub async fn of_artifact(artifact_id: Uuid) -> laravel::Result<Vec<GuardEvidence>> {
    GuardEvidence::query()
        .filter(GuardEvidence::artifact_id.eq(artifact_id))
        .order_by(GuardEvidence::hook.asc())
        .order_by(GuardEvidence::suite_revision.desc())
        .get()
        .await
}

/// Why an artifact cannot be approved yet: a stable code, an actionable message and details.
#[derive(Debug, Clone, Serialize)]
pub struct Problem {
    pub code: &'static str,
    pub message: String,
    pub details: Value,
}

impl Problem {
    fn new(code: &'static str, message: String, details: Value) -> Self {
        Self { code, message, details }
    }
}

/// The approval gate: `Ok` with the evidence that admits `artifact`, or the refusal. `quoted` are
/// the evidence digests the publisher reviewed (optional).
pub async fn require(artifact: &Artifact, environment_id: Option<Uuid>, quoted: &[String]) -> laravel::Result<()> {
    match check(artifact, environment_id, quoted).await? {
        Ok(_) => Ok(()),
        Err(problem) => Err(Refusal::with(problem.code, problem.message, problem.details)),
    }
}

/// The gate's decision, without refusing: what Studio and the provider views explain.
pub async fn check(
    artifact: &Artifact,
    environment_id: Option<Uuid>,
    quoted: &[String],
) -> laravel::Result<Result<Vec<GuardEvidence>, Problem>> {
    let feature = Feature::find(artifact.feature_id).await?.or_not_found()?;
    let mut quoted_rows: Vec<GuardEvidence> = Vec::new();
    for evidence_digest in quoted {
        digest::require_digest(evidence_digest)?;
        let row = GuardEvidence::query()
            .filter(GuardEvidence::document_digest.eq(evidence_digest.as_str()))
            .first()
            .await?;
        let Some(row) = row else {
            return Ok(Err(Problem::new(
                "evidence_missing",
                format!(
                    "No provider evidence {evidence_digest} is recorded. Quote evidence that `eachform evidence show <build>` lists for this artifact, or leave --evidence out."
                ),
                json!({ "evidence": evidence_digest }),
            )));
        };
        if row.artifact_id != artifact.id {
            let other = Artifact::find(row.artifact_id).await?.or_not_found()?;
            return Ok(Err(Problem::new(
                "evidence_wrong_artifact",
                format!(
                    "Evidence {evidence_digest} was recorded for artifact {} ({} {}), not for {} ({} {}). Approve with the evidence of the artifact you approve: `eachform evidence show <build>` lists it.",
                    other.digest, feature.slug, other.version, artifact.digest, feature.slug, artifact.version
                ),
                json!({ "evidence": evidence_digest, "evidenceArtifact": other.digest, "artifact": artifact.digest }),
            )));
        }
        quoted_rows.push(row);
    }

    let hooks = artifact.hooks();
    let active_contract = match environment_id {
        Some(id) => active_contract(id).await?,
        None => None,
    };
    let recorded = of_artifact(artifact.id).await?;
    let mut admitted = Vec::new();
    for hook in hooks.as_slice() {
        let Some(suite) = guard_suites::current(artifact.application_id, &feature.slug, hook).await? else {
            return Ok(Err(Problem::new(
                "evidence_missing",
                format!(
                    "No provider suite covers {hook} of {}. Approving a guard needs passing provider tests: push the suite (`eachform suite push <suite.json> --app <app> --feature {}`), rebuild, and approve the new build.",
                    feature.slug, feature.slug
                ),
                json!({ "hook": hook, "artifact": artifact.digest }),
            )));
        };
        let suite_details = json!({ "revision": suite.revision, "digest": suite.digest });
        let candidate = quoted_rows
            .iter()
            .find(|row| row.hook == *hook)
            .or_else(|| {
                recorded
                    .iter()
                    .find(|row| row.hook == *hook && row.suite_id == suite.id)
            })
            .or_else(|| recorded.iter().find(|row| row.hook == *hook));
        let Some(evidence) = candidate else {
            return Ok(Err(Problem::new(
                "evidence_missing",
                format!(
                    "Artifact {} ({} {}) has no provider evidence for {hook}: its build ran no suite revision {} ({}). Rebuild the feature to run the current suite, then approve the new build.",
                    artifact.digest, feature.slug, artifact.version, suite.revision, suite.digest
                ),
                json!({ "hook": hook, "artifact": artifact.digest, "suite": suite_details }),
            )));
        };
        if evidence.suite_id != suite.id {
            return Ok(Err(Problem::new(
                "evidence_stale",
                format!(
                    "Evidence {} for {hook} ran suite revision {} ({}); the current suite is revision {} ({}). Rebuild the feature to run the current suite, then approve the new build.",
                    evidence.document_digest,
                    evidence.suite_revision,
                    evidence.suite_digest,
                    suite.revision,
                    suite.digest
                ),
                json!({ "hook": hook, "evidence": evidence.document_digest, "suite": suite_details }),
            )));
        }
        if let Some(active) = active_contract.as_deref()
            && evidence.contract_digest != active
        {
            return Ok(Err(Problem::new(
                "evidence_stale",
                format!(
                    "Evidence {} for {hook} was recorded against contract {}; the environment's active contract is {active}. Rebuild against the active contract, then approve the new build.",
                    evidence.document_digest, evidence.contract_digest
                ),
                json!({ "hook": hook, "evidence": evidence.document_digest, "contract": active }),
            )));
        }
        if evidence.outcome == EvidenceOutcome::Failed {
            let failures: Vec<String> = serde_json::from_value(evidence.failures.clone())?;
            let quoted_failures: Vec<&str> = failures.iter().take(QUOTED_FAILURES).map(String::as_str).collect();
            let more = failures.len().saturating_sub(QUOTED_FAILURES);
            return Ok(Err(Problem::new(
                "evidence_failed",
                format!(
                    "The provider suite for {hook} (revision {}) failed on artifact {}: {} of {} cases passed. Failed: {}{}. Fix the feature, rebuild, and approve the new build.",
                    evidence.suite_revision,
                    artifact.digest,
                    evidence.passed,
                    evidence.total,
                    quoted_failures.join("; "),
                    if more > 0 {
                        format!(" and {more} more")
                    } else {
                        String::new()
                    }
                ),
                json!({ "hook": hook, "evidence": evidence.document_digest, "failures": failures }),
            )));
        }
        admitted.push(evidence.clone());
    }
    Ok(Ok(admitted))
}

/// Whether a succeeded build's artifact ran the current suite of every hook it guards. A build
/// whose evidence is out of date (or that ran no suite that now exists) is built again on request
/// rather than reused: a new suite revision needs a new artifact (ADR-0026).
pub async fn ran_current_suites(run: &BuildRun) -> laravel::Result<bool> {
    let Some(artifact) = Artifact::query()
        .filter(Artifact::build_run_id.eq(run.id))
        .first()
        .await?
    else {
        return Ok(true);
    };
    let feature = Feature::find(artifact.feature_id).await?.or_not_found()?;
    let recorded = of_artifact(artifact.id).await?;
    for hook in artifact.hooks().as_slice() {
        if let Some(suite) = guard_suites::current(artifact.application_id, &feature.slug, hook).await?
            && !recorded.iter().any(|row| row.suite_id == suite.id)
        {
            return Ok(false);
        }
    }
    Ok(true)
}

async fn active_contract(environment_id: Uuid) -> laravel::Result<Option<String>> {
    let environment = Environment::find(environment_id).await?.or_not_found()?;
    let Some(id) = environment.active_contract_id else {
        return Ok(None);
    };
    Ok(ContractSnapshot::find(id).await?.map(|snapshot| snapshot.digest))
}

/// Studio's and the provider's explanation for an artifact awaiting approval: `None` when it
/// guards nothing.
pub async fn status(artifact: &Artifact, environment_id: Option<Uuid>) -> laravel::Result<Option<Value>> {
    if artifact.hooks().as_slice().is_empty() {
        return Ok(None);
    }
    if artifact.is_approved() {
        return Ok(Some(json!({ "state": "approved" })));
    }
    Ok(Some(match check(artifact, environment_id, &[]).await? {
        Ok(evidence) => json!({
            "state": "passed",
            "evidence": evidence.iter().map(view).collect::<Vec<_>>(),
        }),
        Err(problem) => json!({
            "state": problem.code.trim_start_matches("evidence_"),
            "code": problem.code,
            "reason": problem.message,
        }),
    }))
}
