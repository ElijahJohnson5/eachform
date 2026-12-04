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
use std::thread::JoinHandle;
use std::time::{Duration, Instant};

use eachform_runtime::sandbox::{
    CancelToken, CompileBudget, EngineConfig, GuardModule, GuardOutcome, Limits, SandboxEngine,
    UnavailableKind, evaluate_guard, evaluate_guard_with,
};
use serde_json::{Value, json};

/// Directory with guest modules built by `mise run guests:build`.
pub fn guests_dir() -> PathBuf {
    std::env::var_os("EACHFORM_GUEST_WASM_DIR").map_or_else(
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
    ENGINE.get_or_init(|| SandboxEngine::new(engine_config()).expect("engine"))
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

/// One tenant's flood of spinning evaluations that hold their admission permits until
/// [`Flood::stop`]: neither fuel nor a deadline can end them during a test, so whether another
/// tenant is served depends only on admission, not on how fast the machine runs the spinners.
pub struct Flood {
    release: CancelToken,
    holders: Vec<JoinHandle<GuardOutcome>>,
}

impl Flood {
    /// Starts `count` evaluations of `spin` for `envelope`'s tenant and returns once that tenant's
    /// admission share is saturated: an evaluation of `probe` for the same envelope then reports
    /// "deadline passed while queued". Panics if that is not seen within `not_hung`.
    pub fn start(
        spin: &GuardModule,
        probe: &GuardModule,
        envelope: &[u8],
        count: usize,
        not_hung: Duration,
    ) -> Self {
        let release = CancelToken::new();
        let hold = Limits {
            // The longest deadline `Limits` accepts (`TIMEOUT_RANGE`).
            timeout: Duration::from_secs(60),
            total_timeout: Duration::from_secs(60),
            fuel: None,
            ..Limits::default()
        };
        let holders = (0..count)
            .map(|_| {
                let (spin, envelope, hold, release) = (
                    spin.clone(),
                    envelope.to_vec(),
                    hold.clone(),
                    release.clone(),
                );
                std::thread::spawn(move || {
                    evaluate_guard_with(&spin, &envelope, &hold, &release, None).0
                })
            })
            .collect();
        let flood = Self { release, holders };
        // A short probe either runs (share not yet full; or, on a saturated machine, times out
        // while executing) or is refused while queued, which only happens once the share is full.
        let probe_limits = Limits {
            timeout: Duration::from_millis(50),
            ..Limits::default()
        };
        let waiting_since = Instant::now();
        loop {
            let outcome = evaluate_guard(probe, envelope, &probe_limits);
            if let GuardOutcome::Unavailable(u) = &outcome
                && u.detail.contains("queued")
            {
                return flood;
            }
            assert!(
                waiting_since.elapsed() < not_hung,
                "the flood never saturated its tenant's share: {outcome:?}"
            );
            std::thread::sleep(Duration::from_millis(10));
        }
    }

    /// Cancels the flood; every spinner ends cancelled (running or still queued), none by a bound.
    pub fn stop(self) {
        self.release.cancel();
        for holder in self.holders {
            let outcome = holder.join().expect("spinner thread");
            assert_eq!(
                outcome.unavailable_kind(),
                Some(UnavailableKind::Cancelled),
                "{outcome:?}"
            );
        }
    }
}

/// Compile-probe wall clock for tests: a backstop a saturated machine cannot reach (the 30 s
/// default was, compiling the 2.4 MB reference guard at load 100). The CPU budget still bounds
/// every compile; tests about the wall budget set their own.
pub const TEST_COMPILE_WALL: Duration = Duration::from_secs(300);

/// Production engine settings with [`TEST_COMPILE_WALL`].
pub fn engine_config() -> EngineConfig {
    EngineConfig {
        compile: CompileBudget {
            wall_time: TEST_COMPILE_WALL,
            ..CompileBudget::default()
        },
        ..EngineConfig::default()
    }
}
