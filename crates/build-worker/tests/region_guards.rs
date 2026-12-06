//! A guard and a region layout in one template bundle (ADR-0031, ADR-0022), as `eachform plan
//! build` lowers a plan that rearranges a region and adds guards: the build compiles the guard,
//! pins the layout beside it, and the runtime's verification accepts the artifact
//! (Docker-backed; see `support::docker_tests`).

#![allow(
    clippy::expect_used,
    clippy::panic,
    clippy::unwrap_used,
    reason = "test code: helpers outside #[test] functions too"
)]

mod support;

use std::time::Duration;

use eachform_build_worker::report::Outcome;
use eachform_protocol::{FeatureManifest, decode, digest_bytes};
use serde_json::{Value, json};
use support::{build, builder, codes, containers, docker_tests, example, label, sandbox_config};

const REGION: &str = "job.details.main";
const LAYOUT: &str = "regions/job-details-main.json";

/// The example (sidebar panel, completion guard) with the job page rearranged too: photos first,
/// then the checklist, the summary hidden.
fn guarded_layout() -> eachform_build_worker::source::SourceBundle {
    let source = example();
    let mut template: Value = serde_json::from_slice(source.file("feature.json").unwrap()).unwrap();
    template["requires"]["slots"][REGION] = json!("^1.0.0");
    template["requires"]["components"] = json!({ "jobChecklist": "^1.0.0", "jobPhotos": "^1.0.0" });
    template["ui"][REGION] = json!(LAYOUT);
    let layout = json!({
        "protocol": 1,
        "data": {},
        "root": {
            "type": "stack",
            "children": [
                { "type": "hostBlock", "block": "jobPhotos" },
                { "type": "hostBlock", "block": "jobChecklist" }
            ]
        }
    });
    let source = support::with_file(
        &source,
        "feature.json",
        &serde_json::to_string_pretty(&template).unwrap(),
    );
    support::with_file(
        &source,
        LAYOUT,
        &serde_json::to_string_pretty(&layout).unwrap(),
    )
}

#[test]
fn a_guard_and_a_layout_build_into_one_artifact() {
    if !docker_tests() {
        return;
    }
    let label = label("region-guards");
    let builder = builder(sandbox_config(&label, Duration::from_secs(180)), false);
    let result = build(&builder, &guarded_layout());
    assert_eq!(
        result.report.outcome,
        Outcome::Succeeded,
        "{:#?}",
        result.report
    );
    let artifact = result.artifact.as_ref().unwrap();
    let manifest: FeatureManifest = decode(&artifact.files["manifest.json"]).unwrap();
    let pinned = &manifest.ui[REGION];
    assert_eq!(pinned.path, LAYOUT);
    assert_eq!(
        pinned.digest.as_str(),
        digest_bytes(
            &eachform_protocol::canonical_json(
                &serde_json::from_slice::<Value>(&artifact.files[LAYOUT]).unwrap()
            )
            .unwrap()
        )
        .as_str()
    );
    assert_eq!(
        manifest.logic["job.beforeComplete"].path,
        "hooks/before-complete.wasm"
    );
    assert!(artifact.files.contains_key("hooks/before-complete.wasm"));
    assert!(artifact.descriptor.files.contains_key(LAYOUT));
    assert!(containers(&label).is_empty());

    // A layout placing a block the region does not offer is refused by the runtime's checks.
    let bad = support::with_file(
        &guarded_layout(),
        LAYOUT,
        r#"{"protocol":1,"data":{},"root":{"type":"hostBlock","block":"jobNotes"}}"#,
    );
    let refused = build(&builder, &bad);
    assert_eq!(refused.report.outcome, Outcome::Failed);
    assert!(
        codes(&refused)
            .iter()
            .any(|code| code.starts_with("manifest.")),
        "{:?}",
        codes(&refused)
    );
}
