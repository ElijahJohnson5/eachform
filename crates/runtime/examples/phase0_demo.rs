//! Phase 0 demo: the compiled TypeScript `installation-compliance` guard running in the Rust
//! sandbox. Run with `mise run demo:phase0` (builds the guests first).
//!
//! 1. Every shared protocol fixture for the reference rule, with expected vs actual and timing.
//! 2. Tenant B (no feature installed, installation state known): the hook allows.
//! 3. Several guards on one hook: deny wins, reasons in stable feature-id order.
//! 4. Hostile guests: loops, memory floods, oversize output and capabilities fail closed.
//!
//! Exits non-zero if any outcome differs from what it should be.
#![allow(
    clippy::print_stdout,
    reason = "a demo binary whose whole purpose is printing a report"
)]

use std::error::Error;
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

use eachform_protocol::UnavailableKind;
use eachform_runtime::sandbox::{
    CancelToken, EngineConfig, GuardModule, GuardOutcome, Limits, SandboxEngine, evaluate_guard,
    evaluate_hook,
};
use serde_json::{Value, json};

const TRACE_ID: &str = "4bf92f3577b34da6a3ce929d0e0e4736";

fn repo_root() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../..")
}

fn read(path: &Path) -> Result<Vec<u8>, Box<dyn Error>> {
    std::fs::read(path).map_err(|e| format!("{}: {e}", path.display()).into())
}

fn load(engine: &SandboxEngine, feature: &str, guest: &str) -> Result<GuardModule, Box<dyn Error>> {
    let path = repo_root()
        .join("target/guests")
        .join(format!("{guest}.wasm"));
    let bytes = read(&path).map_err(|e| format!("{e} (run `mise run guests:build`)"))?;
    Ok(engine.load(feature, &bytes)?)
}

fn envelope(tenant: &str, input: &Value) -> Result<Vec<u8>, Box<dyn Error>> {
    Ok(serde_json::to_vec(&json!({
        "protocol": 1,
        "hook": "job.beforeComplete",
        "hookVersion": "1.0.0",
        "context": {
            "appId": "app_demo",
            "environment": "development",
            "tenantId": tenant,
            "actor": { "id": "user_123", "roles": ["technician"] },
            "traceId": TRACE_ID
        },
        "input": input
    }))?)
}

fn describe(outcome: &GuardOutcome) -> String {
    match outcome {
        GuardOutcome::Allowed => "allowed".to_owned(),
        GuardOutcome::Denied { reasons } => {
            let codes: Vec<String> = reasons
                .iter()
                .map(|r| format!("{}:{}", r.feature, r.reason_code.as_deref().unwrap_or("-")))
                .collect();
            format!("denied [{}]", codes.join(", "))
        }
        GuardOutcome::Unavailable(u) => {
            let kind = serde_json::to_value(u.unavailability.kind)
                .ok()
                .and_then(|v| v.as_str().map(str::to_owned))
                .unwrap_or_default();
            format!("unavailable ({kind})")
        }
    }
}

fn ms(d: Duration) -> String {
    format!("{:>7.2} ms", d.as_secs_f64() * 1000.0)
}

struct Report {
    failures: Vec<String>,
}

impl Report {
    fn check(&mut self, label: &str, ok: bool, got: &str) {
        if !ok {
            self.failures.push(format!("{label}: got {got}"));
        }
    }
}

fn main() -> Result<(), Box<dyn Error>> {
    let mut report = Report {
        failures: Vec::new(),
    };
    let started = Instant::now();
    let engine = SandboxEngine::new(EngineConfig::default())?;
    let compliance = load(&engine, "installation-compliance", "before-complete")?;
    println!(
        "Loaded and compiled the installation-compliance guard in {} (cached by digest after this)\n",
        ms(started.elapsed())
    );
    // Fuel bounds CPU deterministically; a generous wall clock avoids noise on a busy machine.
    let limits = Limits {
        timeout: Duration::from_secs(2),
        ..Limits::default()
    };

    // 1. Shared fixtures -------------------------------------------------------------------------
    println!("1. Reference rule: shared protocol fixtures (tenant A, feature installed)");
    let fixtures_dir = repo_root().join("protocol/fixtures");
    let guards: Value = serde_json::from_slice(&read(
        &fixtures_dir.join("guards/installation-compliance.json"),
    )?)?;
    let cases = guards["cases"]
        .as_object()
        .ok_or("guard fixture file has no cases")?;
    for (path, expected) in cases {
        let bytes = read(&fixtures_dir.join(path))?;
        let t = Instant::now();
        let outcome = evaluate_guard(&compliance, &bytes, &limits);
        let elapsed = t.elapsed();
        let expected_allowed = expected["allowed"].as_bool();
        let ok = match (&outcome, expected_allowed) {
            (GuardOutcome::Allowed, Some(true)) => true,
            (GuardOutcome::Denied { reasons }, Some(false)) => {
                reasons.len() == 1
                    && reasons[0].reason_code.as_deref() == expected["reasonCode"].as_str()
            }
            _ => false,
        };
        let name = Path::new(path)
            .file_stem()
            .and_then(|s| s.to_str())
            .unwrap_or(path);
        println!(
            "   {} {:<48} {:<58} {}",
            if ok { "ok  " } else { "FAIL" },
            name,
            describe(&outcome),
            ms(elapsed)
        );
        report.check(path, ok, &describe(&outcome));
    }

    // 2. Tenant B ---------------------------------------------------------------------------------
    println!("\n2. Tenant B: same commercial job, no feature installed (installation state known)");
    let risky_job = json!({
        "job": { "id": "job_42", "kind": "commercial", "valueCents": 750_000, "status": "in_progress" },
        "evidence": { "verifiedPhotoRefs": [], "checklistComplete": false, "supervisorApproval": null }
    });
    let tenant_b = evaluate_hook(
        &[],
        &envelope("tenant-b", &risky_job)?,
        &limits,
        &CancelToken::new(),
    );
    println!("   tenant-b -> {}", describe(&tenant_b));
    report.check(
        "tenant-b",
        tenant_b == GuardOutcome::Allowed,
        &describe(&tenant_b),
    );
    let tenant_a = evaluate_hook(
        std::slice::from_ref(&compliance),
        &envelope("tenant-a", &risky_job)?,
        &limits,
        &CancelToken::new(),
    );
    println!("   tenant-a -> {}", describe(&tenant_a));
    report.check(
        "tenant-a",
        matches!(tenant_a, GuardOutcome::Denied { .. }),
        &describe(&tenant_a),
    );

    // 3. Deny wins ----------------------------------------------------------------------------------
    println!("\n3. Several guards on job.beforeComplete: deny wins, stable feature-id order");
    let allow_all = load(&engine, "zz-allow-all", "allow-all")?;
    let deny_all = load(&engine, "aa-deny-all", "deny-all")?;
    let t = Instant::now();
    let combined = evaluate_hook(
        &[allow_all.clone(), compliance, deny_all],
        &envelope("tenant-a", &risky_job)?,
        &limits,
        &CancelToken::new(),
    );
    println!(
        "   [zz-allow-all, installation-compliance, aa-deny-all] -> {}  {}",
        describe(&combined),
        ms(t.elapsed())
    );
    let ordered = match &combined {
        GuardOutcome::Denied { reasons } => {
            reasons
                .iter()
                .map(|r| r.feature.as_str())
                .collect::<Vec<_>>()
                == ["aa-deny-all", "installation-compliance"]
        }
        _ => false,
    };
    report.check("deny-wins", ordered, &describe(&combined));
    let all_allow = evaluate_hook(
        std::slice::from_ref(&allow_all),
        &envelope("tenant-a", &risky_job)?,
        &limits,
        &CancelToken::new(),
    );
    println!("   [zz-allow-all] -> {}", describe(&all_allow));
    report.check(
        "allow-only",
        all_allow == GuardOutcome::Allowed,
        &describe(&all_allow),
    );

    // 4. Hostile guests -------------------------------------------------------------------------
    println!("\n4. Hostile guest: every misbehaviour fails closed (never allowed)");
    let hostile = load(&engine, "hostile", "hostile")?;
    // Default fuel and memory limits; the 2 s wall clock (as in the test matrix) lets the memory
    // flood reach the memory ceiling rather than the deadline on a slow machine.
    let hostile_limits = Limits {
        timeout: Duration::from_secs(2),
        ..Limits::default()
    };
    let no_fuel = Limits {
        fuel: None,
        ..hostile_limits.clone()
    };
    // (label, mode, limits, acceptable kinds). Fuel exhaustion is reported as `timeout`: it is the
    // deterministic CPU budget. With fuel off, the memory flood has to hit the memory ceiling.
    let hostile_cases: [(&str, &str, &Limits, &[UnavailableKind]); 9] = [
        ("loop", "loop", &hostile_limits, &[UnavailableKind::Timeout]),
        (
            "memory",
            "memory",
            &hostile_limits,
            &[UnavailableKind::Timeout, UnavailableKind::LimitExceeded],
        ),
        (
            "memory/no-fuel",
            "memory",
            &no_fuel,
            &[UnavailableKind::LimitExceeded],
        ),
        (
            "big-output",
            "big-output",
            &hostile_limits,
            &[UnavailableKind::InvalidOutput],
        ),
        (
            "extra-field",
            "extra-field",
            &hostile_limits,
            &[UnavailableKind::InvalidOutput],
        ),
        ("throw", "throw", &hostile_limits, &[UnavailableKind::Trap]),
        ("http", "http", &hostile_limits, &[UnavailableKind::Trap]),
        ("fetch", "fetch", &hostile_limits, &[UnavailableKind::Trap]),
        ("clock", "clock", &hostile_limits, &[UnavailableKind::Trap]),
    ];
    for (label, mode, case_limits, expected_kinds) in hostile_cases {
        let t = Instant::now();
        let outcome = evaluate_guard(
            &hostile,
            &envelope("tenant-a", &json!({ "mode": mode }))?,
            case_limits,
        );
        let elapsed = t.elapsed();
        // Capability probes (http/fetch/clock) hit a host import that traps by design.
        let (ok, why) = match &outcome {
            GuardOutcome::Unavailable(u) => (
                expected_kinds.contains(&u.unavailability.kind),
                u.detail
                    .lines()
                    .next()
                    .unwrap_or("")
                    .chars()
                    .take(60)
                    .collect::<String>(),
            ),
            GuardOutcome::Denied { .. } | GuardOutcome::Allowed => (false, String::new()),
        };
        println!(
            "   {} {:<15} -> {:<26} {}  {}",
            if ok { "ok  " } else { "FAIL" },
            label,
            describe(&outcome),
            ms(elapsed),
            why
        );
        report.check(label, ok, &describe(&outcome));
    }

    println!();
    if report.failures.is_empty() {
        println!(
            "Phase 0 demo: all outcomes as expected ({} total).",
            ms(started.elapsed())
        );
        Ok(())
    } else {
        for failure in &report.failures {
            println!("FAILED {failure}");
        }
        Err(format!("{} unexpected outcome(s)", report.failures.len()).into())
    }
}
