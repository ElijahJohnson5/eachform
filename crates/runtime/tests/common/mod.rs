//! Shared helpers for sandbox integration tests.
#![allow(
    dead_code,
    unreachable_pub,
    clippy::expect_used,
    clippy::panic,
    clippy::needless_pass_by_value,
    reason = "test helpers; each test binary uses a different subset"
)]

use std::path::PathBuf;
use std::sync::OnceLock;

use adaptive_runtime::sandbox::{EngineConfig, GuardModule, SandboxEngine};
use serde_json::{Value, json};

/// Directory with guest modules built by `mise run guests:build`.
pub fn guests_dir() -> PathBuf {
    std::env::var_os("ADAPTIVE_GUEST_WASM_DIR").map_or_else(
        || PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../target/guests"),
        PathBuf::from,
    )
}

/// Bytes of a compiled TypeScript guest (`<name>.wasm`).
pub fn guest_bytes(name: &str) -> Vec<u8> {
    let path = guests_dir().join(format!("{name}.wasm"));
    std::fs::read(&path).unwrap_or_else(|e| {
        panic!(
            "missing guest {} ({e}); run `mise run guests:build` first",
            path.display()
        )
    })
}

/// Process-wide engine (one per test process, as in production).
pub fn engine() -> &'static SandboxEngine {
    static ENGINE: OnceLock<SandboxEngine> = OnceLock::new();
    ENGINE.get_or_init(|| SandboxEngine::new(EngineConfig::default()).expect("engine"))
}

/// Loads (verifies + compiles, cached by digest) a compiled TypeScript guest.
pub fn load(feature: &str, name: &str) -> GuardModule {
    engine()
        .load(feature, &guest_bytes(name))
        .expect("guest verifies")
}

/// Loads a WAT test module.
pub fn load_wat(feature: &str, wat: &str) -> GuardModule {
    engine()
        .load(feature, &wat::parse_str(wat).expect("valid wat"))
        .expect("wat guest verifies")
}

/// Trace id used by every test envelope.
pub const TRACE_ID: &str = "4bf92f3577b34da6a3ce929d0e0e4736";

/// A valid envelope for tenant `tenant` with the given hook input.
pub fn envelope(tenant: &str, input: Value) -> Vec<u8> {
    serde_json::to_vec(&json!({
        "protocol": 1,
        "hook": "job.beforeComplete",
        "hookVersion": "1.0.0",
        "context": {
            "appId": "app_01J",
            "environment": "development",
            "tenantId": tenant,
            "actor": { "id": "user_123", "roles": ["technician"] },
            "traceId": TRACE_ID
        },
        "input": input
    }))
    .expect("serialize")
}

/// Envelope selecting a hostile-guest mode.
pub fn mode(mode: &str) -> Vec<u8> {
    envelope("tenant-a", json!({ "mode": mode }))
}

/// `job.beforeComplete` input.
pub fn job(
    kind: &str,
    value_cents: u64,
    photos: usize,
    checklist: bool,
    approved: Option<bool>,
) -> Value {
    let photos: Vec<Value> = (1..=photos)
        .map(|i| json!({ "id": format!("ph_{i}") }))
        .collect();
    json!({
        "job": { "id": "job_1", "kind": kind, "valueCents": value_cents, "status": "in_progress" },
        "evidence": {
            "verifiedPhotoRefs": photos,
            "checklistComplete": checklist,
            "supervisorApproval": approved.map(|a| json!({ "approved": a, "approverId": "user_9" }))
        }
    })
}

/// WAT prelude: imports the kernel output functions and defines `$out(ptr, len)` which copies a
/// region of linear memory into a kernel block and sets it as the output.
pub const KERNEL_PRELUDE: &str = r#"
  (import "extism:host/env" "alloc" (func $alloc (param i64) (result i64)))
  (import "extism:host/env" "store_u8" (func $store_u8 (param i64 i32)))
  (import "extism:host/env" "output_set" (func $output_set (param i64 i64)))
"#;

/// Functions appended after the imports and memory of a WAT guest.
pub const KERNEL_HELPERS: &str = r#"
  (func $out (param $ptr i32) (param $len i32)
    (local $k i64) (local $i i32)
    (local.set $k (call $alloc (i64.extend_i32_u (local.get $len))))
    (block $done
      (loop $copy
        (br_if $done (i32.ge_u (local.get $i) (local.get $len)))
        (call $store_u8
          (i64.add (local.get $k) (i64.extend_i32_u (local.get $i)))
          (i32.load8_u (i32.add (local.get $ptr) (local.get $i))))
        (local.set $i (i32.add (local.get $i) (i32.const 1)))
        (br $copy)))
    (call $output_set (local.get $k) (i64.extend_i32_u (local.get $len))))
"#;

/// A WAT guard whose `evaluate` runs `body` and then outputs `{"allowed":true}`.
pub fn wat_guard(extra_imports: &str, body: &str) -> String {
    format!(
        r#"(module
  {KERNEL_PRELUDE}
  {extra_imports}
  (memory (export "memory") 1)
  (data (i32.const 0) "{{\"allowed\":true}}")
  {KERNEL_HELPERS}
  (func (export "evaluate") (result i32)
    {body}
    (call $out (i32.const 0) (i32.const 16))
    (i32.const 0)))"#
    )
}
