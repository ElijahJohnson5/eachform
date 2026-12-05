//! The build's outcome: the report and, for a successful build, the artifact descriptor.

use std::collections::BTreeMap;

use eachform_protocol::{canonical_json, digest_bytes};

use super::{Artifact, BuildInput, BuildResult, Builder, MANIFEST_FILE, Run, Validated};
use crate::diag::{self, Diagnostic};
use crate::report::{
    self, ArtifactDescriptor, BuildProvenance, BuildReport, DigestRef, ManifestRef, Outcome,
    StageName, StageOutcome,
};

/// Builds the report and, for a successful build, the descriptor. Both are checked against the
/// protocol before they leave the worker; a descriptor the protocol refuses fails the build.
pub(super) fn finish(
    run: Run,
    built: Option<(BTreeMap<String, Vec<u8>>, Validated)>,
    input: &BuildInput<'_>,
    builder: &Builder,
) -> BuildResult {
    let succeeded = built.is_some()
        && run
            .stages
            .iter()
            .all(|stage| stage.outcome == StageOutcome::Succeeded);
    let retryable = run.retryable;
    let Some((files, validated)) = built.filter(|_| succeeded) else {
        let (report, report_json) = report_of(run, false);
        return BuildResult {
            report,
            report_json,
            artifact: None,
            retryable,
        };
    };
    let fallback = run.clone();
    let (report, report_json) = report_of(run, true);
    match descriptor(files, &validated, &report_json, input, builder) {
        Ok(artifact) => BuildResult {
            report,
            report_json,
            artifact: Some(artifact),
            retryable,
        },
        Err(message) => {
            let mut run = fallback;
            if let Some(stage) = run.stages.iter_mut().find(|s| s.name == StageName::Compile) {
                stage.outcome = StageOutcome::Failed;
            }
            run.diagnostics
                .push(Diagnostic::error("artifact.invalid", message));
            let (report, report_json) = report_of(run, false);
            BuildResult {
                report,
                report_json,
                artifact: None,
                retryable,
            }
        }
    }
}

/// The report of `run` and its exact bytes (canonical JSON), checked against the protocol. A
/// report the protocol would refuse (it cannot happen with sanitized diagnostics) is replaced by
/// a minimal failed one, so the control plane always gets a valid report.
pub(super) fn report_of(mut run: Run, succeeded: bool) -> (BuildReport, Vec<u8>) {
    diag::cap(&mut run.diagnostics);
    let report = BuildReport {
        protocol: eachform_protocol::PROTOCOL_VERSION,
        outcome: if succeeded {
            Outcome::Succeeded
        } else {
            Outcome::Failed
        },
        stages: run.stages.clone(),
        diagnostics: run.diagnostics.iter().cloned().map(Into::into).collect(),
        tests: run.tests.clone(),
        reproducible: run.reproducible,
        evidence: run.evidence.clone(),
    };
    let report_json = canonical_json(&report).unwrap_or_default();
    match report::check_report(&report_json) {
        Ok(()) => (report, report_json),
        Err(error) => {
            let report = BuildReport {
                protocol: eachform_protocol::PROTOCOL_VERSION,
                outcome: Outcome::Failed,
                stages: run.stages,
                diagnostics: vec![
                    Diagnostic::error(
                        "internal",
                        format!("the build report is not a valid build-report: {error}"),
                    )
                    .into(),
                ],
                tests: Vec::new(),
                reproducible: None,
                evidence: Vec::new(),
            };
            let report_json = canonical_json(&report).unwrap_or_default();
            (report, report_json)
        }
    }
}

pub(super) fn descriptor(
    files: BTreeMap<String, Vec<u8>>,
    validated: &Validated,
    report_json: &[u8],
    input: &BuildInput<'_>,
    builder: &Builder,
) -> Result<Artifact, String> {
    let manifest = files
        .get(MANIFEST_FILE)
        .ok_or("the artifact has no manifest.json")?;
    let toolchain = builder.sandbox.toolchain();
    let descriptor = ArtifactDescriptor {
        protocol: eachform_protocol::PROTOCOL_VERSION,
        app: input
            .app
            .map_or_else(|| validated.contract.app_id.clone(), str::to_owned),
        feature: input.source.feature().to_owned(),
        version: validated.template.version().to_owned(),
        manifest: ManifestRef {
            path: MANIFEST_FILE.to_owned(),
            digest: digest_bytes(manifest).as_str().to_owned(),
            size: manifest.len() as u64,
        },
        files: files
            .iter()
            .map(|(path, bytes)| (path.clone(), report::blob_ref(bytes)))
            .collect(),
        source: DigestRef {
            digest: input.source.digest().map_err(|d| d.message)?,
        },
        contract: DigestRef {
            digest: validated.contract_digest.clone(),
        },
        build: BuildProvenance {
            build_run_id: input.build_run_id.to_owned(),
            report: report::blob_ref(report_json),
            toolchain: report::toolchain(
                &toolchain.extism_js,
                &toolchain.binaryen,
                &toolchain.guest_sdk,
                &toolchain.image,
            ),
        },
    };
    report::check_descriptor(&descriptor)
        .map_err(|error| format!("the artifact descriptor is invalid: {error}"))?;
    let descriptor_json = report::descriptor_json(&descriptor)?;
    let digest = digest_bytes(&descriptor_json).as_str().to_owned();
    Ok(Artifact {
        descriptor,
        descriptor_json,
        digest,
        files,
    })
}
