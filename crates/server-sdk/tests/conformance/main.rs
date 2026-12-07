//! The host-SDK conformance suite (`protocol/fixtures/host-sdk/`) against the Rust SDK.
//!
//! Runs every contract and operation case and fails if the folder holds a case file or a case
//! kind this runner does not know. The `values/` files test `eachform_protocol::values`, the
//! value functions this SDK calls, and run in `crates/protocol/tests/host_sdk_values.rs`; they
//! are listed here (each must still exist, so a new one fails the run).

#![allow(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::panic,
    clippy::print_stdout
)]

mod expectations;
mod operations;
mod registrations;
mod scripted_runtime;
mod store;
mod studio;
mod studio_servers;
mod support;
#[cfg(feature = "postgres")]
mod transaction;

use std::collections::BTreeMap;

use eachform_server::protocol::canonical_json;
use serde_json::Value;

use crate::expectations::operation_problems;
use crate::operations::run_operation;
use crate::registrations::{builder_for, registrations};
use crate::store::Backend;
use crate::support::{read_json, str_of, suite_dir};

const CONTRACT_FILE: &str = "contract.json";
const STUDIO_FILE: &str = "studio.json";
const OPERATION_FILES: [&str; 11] = [
    "runtime-calls.json",
    "fail-closed.json",
    "installation-index.json",
    "handlers.json",
    "pages.json",
    "submit.json",
    "storage.json",
    "regions.json",
    "actions.json",
    "sequences.json",
    "guard-fleet.json",
];
/// Value-function cases, run by `crates/protocol` (the functions live there): listed, never
/// silently skipped.
const NOT_COVERED: [&str; 6] = [
    "values/dates.json",
    "values/evaluate.json",
    "values/field-values.json",
    "values/order.json",
    "values/request-day.json",
    "values/stored-values.json",
];

fn json_files(folder: &str) -> Vec<String> {
    let mut files: Vec<String> = std::fs::read_dir(suite_dir().join(folder))
        .unwrap_or_else(|error| panic!("{folder}: {error}"))
        .filter_map(Result::ok)
        .filter_map(|entry| entry.file_name().into_string().ok())
        .filter(|name| name.ends_with(".json"))
        .map(|name| {
            if folder.is_empty() {
                name
            } else {
                format!("{folder}/{name}")
            }
        })
        .collect();
    files.sort();
    files
}

#[test]
fn every_case_file_is_run_or_listed() {
    let mut present = json_files("");
    present.extend(json_files("values"));
    present.sort();
    let mut known: Vec<String> = [CONTRACT_FILE, STUDIO_FILE]
        .iter()
        .chain(OPERATION_FILES.iter())
        .chain(NOT_COVERED.iter())
        .map(|file| (*file).to_owned())
        .collect();
    known.sort();
    assert_eq!(
        present, known,
        "a case file the Rust runner neither runs nor lists as not covered"
    );
    for file in NOT_COVERED {
        let suite = read_json(&suite_dir().join(file));
        let count = suite["cases"].as_array().map_or(0, Vec::len);
        println!("run by crates/protocol/tests/host_sdk_values.rs: {file}, {count} cases");
    }
}

fn contract_problems(test: &Value) -> Vec<String> {
    let Some(expect) = test.get("expect") else {
        return vec!["no expectation".to_owned()];
    };
    let built = builder_for(&registrations(str_of(test, "registrations"))).build();
    if expect.get("refused").is_some() {
        return match built {
            Err(_) => Vec::new(),
            Ok(server) => match (server.export_contract(), server.export_catalog()) {
                (Ok(_), Ok(_)) => {
                    vec!["the SDK accepted registrations the case says it refuses".to_owned()]
                }
                _ => Vec::new(),
            },
        };
    }
    let server = match built {
        Ok(server) => server,
        Err(error) => return vec![format!("the SDK refused: {error}")],
    };
    let (contract, catalog) = match (server.export_contract(), server.export_catalog()) {
        (Ok(contract), Ok(catalog)) => (contract, catalog),
        (Err(error), _) | (_, Err(error)) => return vec![format!("export failed: {error}")],
    };
    let mut problems = Vec::new();
    for (name, document, digest, canonical, actual_digest) in [
        (
            "contract",
            &expect["contract"]["bundle"],
            &expect["contract"]["digest"],
            &contract.canonical_json,
            &contract.digest,
        ),
        (
            "catalog",
            &expect["catalog"]["catalog"],
            &expect["catalog"]["digest"],
            &catalog.canonical_json,
            &catalog.digest,
        ),
    ] {
        let expected = canonical_json(document).unwrap_or_default();
        if expected != canonical.as_bytes() {
            let at = expected
                .iter()
                .zip(canonical.as_bytes())
                .position(|(a, b)| a != b)
                .unwrap_or(expected.len().min(canonical.len()));
            let from = at.saturating_sub(80);
            problems.push(format!(
                "{name}: canonical JSON differs at byte {at}:\n  expected …{}\n  actual   …{}",
                String::from_utf8_lossy(&expected[from..(at + 120).min(expected.len())]),
                &canonical[from.min(canonical.len())..(at + 120).min(canonical.len())],
            ));
        }
        if digest.as_str() != Some(actual_digest.as_str()) {
            problems.push(format!("{name}: digest {actual_digest}, expected {digest}"));
        }
    }
    problems
}

fn report(kind: &str, results: &[(String, Vec<String>)]) {
    let failed: Vec<&(String, Vec<String>)> = results
        .iter()
        .filter(|(_, problems)| !problems.is_empty())
        .collect();
    println!(
        "{kind}: {} of {} cases pass",
        results.len() - failed.len(),
        results.len()
    );
    let details: Vec<String> = failed
        .iter()
        .map(|(name, problems)| format!("- {name}\n    {}", problems.join("\n    ")))
        .collect();
    assert!(
        failed.is_empty(),
        "{kind}: {} cases fail:\n{}",
        failed.len(),
        details.join("\n")
    );
}

#[test]
fn contract_cases() {
    let suite = read_json(&suite_dir().join(CONTRACT_FILE));
    let results: Vec<(String, Vec<String>)> = suite["cases"]
        .as_array()
        .into_iter()
        .flatten()
        .map(|test| (str_of(test, "name").to_owned(), contract_problems(test)))
        .collect();
    assert!(!results.is_empty(), "no contract cases");
    report("contract", &results);
}

async fn operation_file(file: &str) {
    operation_file_on(file, &Backend::Memory, |_| true).await;
}

/// The cases of `file` that `pick` selects, with their storage on `backend`.
async fn operation_file_on(file: &str, backend: &Backend, pick: impl Fn(&Value) -> bool) {
    let suite = read_json(&suite_dir().join(file));
    let mut results = Vec::new();
    let mut calls: BTreeMap<String, usize> = BTreeMap::new();
    for test in suite["cases"]
        .as_array()
        .into_iter()
        .flatten()
        .filter(|t| pick(t))
    {
        let kind = test["call"]
            .as_object()
            .and_then(|call| call.keys().next().cloned())
            .unwrap_or_default();
        *calls.entry(kind).or_default() += 1;
        let observed = run_operation(&suite, test, backend).await;
        results.push((
            str_of(test, "name").to_owned(),
            operation_problems(&suite, test, &observed),
        ));
    }
    assert!(!results.is_empty(), "{file}: no cases");
    println!("{file} calls: {calls:?}");
    report(file.trim_end_matches(".json"), &results);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn runtime_calls() {
    operation_file("runtime-calls.json").await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn fail_closed() {
    operation_file("fail-closed.json").await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn installation_index() {
    operation_file("installation-index.json").await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn handlers() {
    operation_file("handlers.json").await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn pages() {
    operation_file("pages.json").await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn submit() {
    operation_file("submit.json").await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn storage() {
    operation_file("storage.json").await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn regions() {
    operation_file("regions.json").await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn actions() {
    operation_file("actions.json").await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn sequences() {
    operation_file("sequences.json").await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn guard_fleet() {
    operation_file("guard-fleet.json").await;
}

/// The Studio relay's browser-facing behavior (`studio.json`), with a scripted control plane and
/// a scripted engine process.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn studio_relay() {
    let suite = read_json(&suite_dir().join(STUDIO_FILE));
    let mut results = Vec::new();
    for test in suite["cases"].as_array().into_iter().flatten() {
        let problems = studio::studio_problems(test).await;
        results.push((str_of(test, "name").to_owned(), problems));
    }
    assert!(!results.is_empty(), "studio.json: no cases");
    report("studio", &results);
}

/// Every case with a `store`, on `PostgresStorage` in a scratch schema of the compose Postgres
/// (`mise run infra:up`): the Rust SDK on Postgres leaves the bytes the TS SDK leaves. Skipped,
/// and says so, when no database is reachable.
#[cfg(feature = "postgres")]
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn store_cases_on_postgres() {
    let pool = match store::connect().await {
        Ok(pool) => pool,
        Err(why) => {
            println!("skipped: store cases on Postgres: {why}");
            return;
        }
    };
    let scratch = std::sync::Arc::new(store::Scratch::create(pool, "rsconf").await);
    let backend = Backend::Postgres(std::sync::Arc::clone(&scratch));
    let outcome = tokio::spawn(async move {
        for file in [
            "storage.json",
            "submit.json",
            "pages.json",
            "actions.json",
            "sequences.json",
        ] {
            operation_file_on(file, &backend, |test| test.get("store").is_some()).await;
        }
    })
    .await;
    scratch.drop_schema().await;
    if let Err(error) = outcome {
        std::panic::resume_unwind(error.into_panic());
    }
}
