//! Compares what the SDK did in an operation case with the case's `expect` (as
//! `operation-expect.ts`): the runtime requests, signed under the suite's fixed vector, and every
//! observed result.

use eachform_server::protocol::canonical_json;
use eachform_server::protocol::signing::{body_sha256_hex, sign, signing_string};
use serde_json::Value;

use crate::operations::{Observed, hex_bytes};
use crate::scripted_runtime::Received;
use crate::support::{Bindings, mismatches, str_of, substitute};

/// The signature the case's request has under the suite's fixed vector.
fn vector_signature(suite: &Value, method: &str, path: &str, expected: &Value) -> String {
    let vector = &suite["signatureVector"];
    let mut values = Bindings::new();
    values.insert("<traceId>".to_owned(), vector["traceId"].clone());
    let body = match (
        expected.get("text").and_then(Value::as_str),
        expected.get("json"),
    ) {
        (Some(text), _) => text.as_bytes().to_vec(),
        (None, Some(json)) => canonical_json(&substitute(json, &values)).unwrap_or_default(),
        (None, None) => Vec::new(),
    };
    let secret = hex_bytes(str_of(&suite["server"]["runtime"], "secret"));
    let timestamp = vector["timestamp"].to_string();
    signing_string(
        method,
        path,
        &timestamp,
        str_of(vector, "nonce"),
        &body_sha256_hex(&body),
    )
    .and_then(|string| sign(&secret, &string))
    .unwrap_or_default()
}

fn request_problems(
    suite: &Value,
    expected: &Value,
    actual: &Received,
    bindings: &mut Bindings,
    at: &str,
) -> Vec<String> {
    let mut problems = Vec::new();
    let (method, path) = (str_of(expected, "method"), str_of(expected, "path"));
    if actual.method != method || actual.path != path {
        problems.push(format!(
            "{at}: {} {}, expected {method} {path}",
            actual.method, actual.path
        ));
    }
    let headers = expected["headers"].as_object().cloned().unwrap_or_default();
    for (name, value) in &headers {
        let header = actual.header(name).map(Value::String);
        problems.extend(mismatches(
            value,
            header.as_ref(),
            bindings,
            &format!("{at} header {name}"),
        ));
    }
    for (name, _) in &actual.headers {
        if name.starts_with("x-eachform-") && !headers.contains_key(name) {
            problems.push(format!("{at}: unexpected header {name}"));
        }
    }
    if actual.header("content-encoding").is_some() {
        problems.push(format!("{at}: content-encoding"));
    }
    match expected.get("json") {
        None => {
            if !actual.body.is_empty() {
                problems.push(format!("{at}: expected no body"));
            }
        }
        Some(json) => {
            let parsed = eachform_server::protocol::parse_strict(&actual.body).ok();
            problems.extend(mismatches(
                json,
                parsed.as_ref(),
                bindings,
                &format!("{at} body"),
            ));
            // `text`: the exact bytes of a body that is not canonical JSON.
            let exact = match expected.get("text").and_then(Value::as_str) {
                Some(text) => text.as_bytes().to_vec(),
                None => canonical_json(&substitute(json, bindings)).unwrap_or_default(),
            };
            if exact != actual.body {
                problems.push(format!(
                    "{at}: body bytes are not the expected bytes: {}",
                    String::from_utf8_lossy(&actual.body)
                ));
            }
        }
    }
    if headers.contains_key("x-eachform-signature") {
        if !actual.verified {
            problems.push(format!("{at}: signature does not verify"));
        }
        let vector = vector_signature(suite, method, path, expected);
        if expected.get("signature").and_then(Value::as_str) != Some(vector.as_str()) {
            problems.push(format!(
                "{at}: the case's signature is not the vector signature {vector}"
            ));
        }
    }
    problems
}

/// Where the SDK's behavior differs from the case's `expect`.
pub(crate) fn operation_problems(suite: &Value, test: &Value, observed: &Observed) -> Vec<String> {
    let Some(expect) = test.get("expect") else {
        return vec!["no expectation: run the generator".to_owned()];
    };
    let mut bindings = Bindings::new();
    let mut problems = Vec::new();
    if observed.unexpected > 0 {
        problems.push(format!(
            "{} unscripted runtime requests",
            observed.unexpected
        ));
    }
    let expected_requests = expect["runtimeRequests"]
        .as_array()
        .cloned()
        .unwrap_or_default();
    if observed.requests.len() != expected_requests.len() {
        problems.push(format!(
            "{} runtime requests, expected {}",
            observed.requests.len(),
            expected_requests.len()
        ));
    }
    for (index, (expected, actual)) in expected_requests.iter().zip(&observed.requests).enumerate()
    {
        problems.extend(request_problems(
            suite,
            expected,
            actual,
            &mut bindings,
            &format!("request {index}"),
        ));
    }
    if let Some(response) = expect.get("response") {
        match &observed.response {
            None => problems.push("no response".to_owned()),
            Some((status, headers, json)) => {
                problems.extend(mismatches(
                    &response["status"],
                    Some(&Value::from(*status)),
                    &mut bindings,
                    "status",
                ));
                for (name, value) in response["headers"].as_object().into_iter().flatten() {
                    problems.extend(mismatches(
                        value,
                        headers.get(name),
                        &mut bindings,
                        &format!("header {name}"),
                    ));
                }
                problems.extend(mismatches(
                    &response["json"],
                    Some(json),
                    &mut bindings,
                    "body",
                ));
            }
        }
    }
    for (key, actual) in [
        ("decision", &observed.decision),
        ("health", &observed.health),
        ("refresh", &observed.refresh),
        ("result", &observed.result),
        ("store", &observed.store),
        ("audit", &observed.audit),
    ] {
        match (expect.get(key), actual) {
            (None, None) => {}
            (Some(expected), actual) => {
                problems.extend(mismatches(expected, actual.as_ref(), &mut bindings, key))
            }
            (None, Some(actual)) => problems.push(format!("{key}: unexpected {actual}")),
        }
    }
    // No action events is the same as none expected (the generator writes only a non-empty
    // list).
    let action_audit = observed
        .action_audit
        .clone()
        .unwrap_or_else(|| Value::Array(Vec::new()));
    if expect.get("actionAudit").is_some() || action_audit.as_array().is_some_and(|a| !a.is_empty())
    {
        let expected = expect
            .get("actionAudit")
            .cloned()
            .unwrap_or_else(|| Value::Array(Vec::new()));
        problems.extend(mismatches(
            &expected,
            Some(&action_audit),
            &mut bindings,
            "actionAudit",
        ));
    }
    problems
}
