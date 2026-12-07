//! Runs one operation case against a scripted runtime (as `operations.ts`); `expectations.rs`
//! compares what the SDK did with the case's `expect`.

use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use bytes::Bytes;
use eachform_server::protocol::signature::TrustRoot;
use eachform_server::protocol::{decode, utc::parse_utc_seconds};
use eachform_server::{
    Actor, Cancellation, EachformServer, GuardCall, InstallationIndexOptions, Invocation,
    PageLookup, ReadinessRequest, Resolved, RuntimeConfig, TrustedContext,
};
use serde_json::{Map, Value};

use crate::registrations::{Driver, Host, builder_with, registrations};
use crate::scripted_runtime::{self, Received};
use crate::store::{Backend, dump, seed};
use crate::support::{FixedWallClock, ManualDeadlines, fixtures_dir, read_json, str_of};

pub(crate) const APP_ORIGIN: &str = "https://app.example.test";
const NEVER_ADVANCE_MS: u64 = 60_000;

#[derive(Debug, Default)]
pub(crate) struct Observed {
    pub(crate) requests: Vec<Received>,
    pub(crate) unexpected: usize,
    pub(crate) response: Option<(u16, Map<String, Value>, Value)>,
    pub(crate) decision: Option<Value>,
    pub(crate) health: Option<Value>,
    pub(crate) refresh: Option<Value>,
    pub(crate) result: Option<Value>,
    pub(crate) store: Option<Value>,
    pub(crate) audit: Option<Value>,
    pub(crate) action_audit: Option<Value>,
}

fn page_lookup(call: &Value) -> PageLookup {
    let path = match call.get("path") {
        Some(Value::String(path)) => Some(path.split('/').map(str::to_owned).collect()),
        Some(Value::Array(items)) => Some(
            items
                .iter()
                .map(|item| item.as_str().unwrap_or_default().to_owned())
                .collect(),
        ),
        _ => None,
    };
    PageLookup {
        surface: str_of(call, "surface").to_owned(),
        path,
        slug: call.get("slug").and_then(Value::as_str).map(str::to_owned),
        page_context: call["pageContext"].as_object().cloned().unwrap_or_default(),
    }
}

pub(crate) fn hex_bytes(hex: &str) -> Vec<u8> {
    (0..hex.len())
        .step_by(2)
        .filter_map(|i| {
            hex.get(i..i + 2)
                .and_then(|pair| u8::from_str_radix(pair, 16).ok())
        })
        .collect()
}

pub(crate) fn trust_root(reference: &str) -> TrustRoot {
    let (file, key) = reference.split_once('#').unwrap_or((reference, ""));
    let document = read_json(&fixtures_dir().join(file));
    let root = serde_json::to_vec(&document["trustRoots"][key]).unwrap_or_default();
    decode::<TrustRoot>(&root).unwrap_or_else(|error| panic!("trust root {reference}: {error}"))
}

fn trusted_context(context: &Value) -> Option<TrustedContext> {
    if context.is_null() {
        return None;
    }
    let actor = &context["actor"];
    let roles: Vec<String> = actor["roles"]
        .as_array()
        .map(|roles| {
            roles
                .iter()
                .filter_map(Value::as_str)
                .map(str::to_owned)
                .collect()
        })
        .unwrap_or_default();
    let trusted = TrustedContext::new(
        str_of(context, "tenantId"),
        Actor::new(str_of(actor, "id"), roles),
    );
    Some(match context.get("timeZone").and_then(Value::as_str) {
        Some(zone) => trusted.with_time_zone(zone),
        None => trusted,
    })
}

async fn call(
    server: &EachformServer<Host>,
    test: &Value,
    observed: &mut Observed,
    cancel: &Cancellation,
) {
    let operation = &test["call"];
    let context = trusted_context(&test["context"]);
    if let Some(handler) = operation.get("handler") {
        let body = match (handler.get("text"), handler.get("json")) {
            (Some(text), _) => Bytes::from(text.as_str().unwrap_or_default().to_owned()),
            (None, Some(json)) => Bytes::from(serde_json::to_vec(json).unwrap_or_default()),
            (None, None) => Bytes::new(),
        };
        let mut request = http::Request::builder()
            .method(str_of(handler, "method"))
            .uri(format!("{APP_ORIGIN}{}", str_of(handler, "path")));
        for (name, value) in handler["headers"].as_object().into_iter().flatten() {
            request = request.header(name, value.as_str().unwrap_or_default());
        }
        let request = request
            .body(body)
            .unwrap_or_else(|error| panic!("request: {error}"));
        let resolved = context.map(|context| Resolved { context, host: () });
        let response = server.handle(request, &resolved).await;
        let mut headers = Map::new();
        for name in response.headers().keys() {
            let values: Vec<&str> = response
                .headers()
                .get_all(name)
                .iter()
                .filter_map(|value| value.to_str().ok())
                .collect();
            headers.insert(name.as_str().to_owned(), Value::String(values.join(", ")));
        }
        let body = response.body();
        let json = serde_json::from_slice(body)
            .unwrap_or_else(|_| Value::String(String::from_utf8_lossy(body).into_owned()));
        observed.response = Some((response.status().as_u16(), headers, json));
    } else if let Some(guard) = operation.get("guard") {
        let context = context.unwrap_or_else(|| panic!("a guard call needs a context"));
        let cancelling = guard.get("cancel").and_then(Value::as_str);
        if cancelling == Some("before") {
            cancel.cancel();
        }
        let call = GuardCall {
            trace_id: guard.get("traceId").and_then(Value::as_str),
            member: guard.get("member").and_then(Value::as_str),
            cancel: cancelling.map(|_| cancel),
            ..GuardCall::default()
        };
        let decision = server
            .evaluate_guard(str_of(guard, "hook"), &guard["input"], &context, call)
            .await;
        observed.decision = Some(serde_json::to_value(&decision).unwrap_or_default());
    } else if let Some(readiness) = operation.get("attestGuardReadiness") {
        let request = ReadinessRequest {
            tenant: str_of(readiness, "tenant"),
            hook: str_of(readiness, "hook"),
            challenge: str_of(readiness, "challenge"),
        };
        let result = server
            .attest_guard_readiness(str_of(readiness, "member"), request, None)
            .await;
        observed.result = Some(serde_json::to_value(&result).unwrap_or_default());
    } else if let Some(open) = operation.get("openGuardAttestation") {
        let claims = server.open_guard_attestation(str_of(open, "member"), str_of(open, "token"));
        observed.result = Some(serde_json::json!({ "claims": claims }));
    } else if let Some(page) = operation.get("resolvePage") {
        let resolved = context.map(|context| Resolved { context, host: () });
        let result = server
            .resolve_page(resolved.as_ref(), &page_lookup(page))
            .await
            .unwrap_or_else(|error| panic!("resolve_page: {error}"));
        observed.result = Some(serde_json::to_value(&result).unwrap_or_default());
    } else if let Some(list) = operation.get("listNavigation") {
        let resolved = context.map(|context| Resolved { context, host: () });
        let surface = list.get("surface").and_then(Value::as_str);
        let result = server.list_navigation(resolved.as_ref(), surface).await;
        observed.result = Some(serde_json::to_value(&result).unwrap_or_default());
    } else if let Some(region) = operation.get("resolveRegion") {
        let resolved = context.map(|context| Resolved { context, host: () });
        let region_context = region["context"].as_object().cloned().unwrap_or_default();
        let result = server
            .resolve_region(resolved.as_ref(), str_of(region, "region"), &region_context)
            .await
            .unwrap_or_else(|error| panic!("resolve_region: {error}"));
        observed.result = Some(serde_json::to_value(&result).unwrap_or_default());
    } else if let Some(menu) = operation.get("resolveNavigation") {
        let resolved = context.map(|context| Resolved { context, host: () });
        let name = menu.get("menu").and_then(Value::as_str);
        let preview = menu.get("preview").and_then(Value::as_bool) == Some(true);
        let result = server
            .resolve_navigation(resolved.as_ref(), name, preview)
            .await
            .unwrap_or_else(|error| panic!("resolve_navigation: {error}"));
        observed.result = Some(serde_json::to_value(&result).unwrap_or_default());
    } else if let Some(invoke) = operation.get("invokeAction") {
        let context = context.unwrap_or_else(|| panic!("an action call needs a context"));
        let invocation = Invocation {
            context: &context,
            host: &(),
            idempotency_key: str_of(invoke, "idempotencyKey"),
            trace_id: invoke.get("traceId").and_then(Value::as_str),
        };
        let result = server
            .invoke(str_of(invoke, "action"), &invoke["input"], invocation)
            .await;
        observed.result = Some(match result {
            Ok(output) => serde_json::json!({ "output": output }),
            Err(error) => serde_json::json!({ "error": error.to_problem_details() }),
        });
    } else if let Some(sweep) = operation.get("sweepActionResults") {
        let pages = sweep.get("maxPages").and_then(Value::as_u64).unwrap_or(16);
        let report = server
            .sweep_action_results(
                str_of(sweep, "tenantId"),
                u32::try_from(pages).unwrap_or(u32::MAX),
            )
            .await
            .unwrap_or_else(|error| panic!("sweep_action_results: {error}"));
        observed.result = Some(serde_json::to_value(report).unwrap_or_default());
    } else if operation.get("health").is_some() {
        observed.health = Some(server.runtime_health(None).await.report);
    } else if operation.get("refreshInstallationIndex").is_some() {
        let refresh = server.refresh_installation_index().await;
        observed.refresh = Some(serde_json::to_value(&refresh).unwrap_or_default());
    } else {
        panic!("a call kind the Rust runner does not cover: {operation}");
    }
}

async fn until_requests(runtime: &scripted_runtime::ScriptedRuntime, count: usize) {
    let started = Instant::now();
    while runtime.requests().len() < count {
        assert!(
            started.elapsed() < Duration::from_secs(10),
            "the scripted runtime got {} requests, expected {count}",
            runtime.requests().len()
        );
        tokio::time::sleep(Duration::from_millis(1)).await;
    }
}

async fn until_stalled(driver: &Driver) {
    while driver.stalled() == 0 {
        tokio::time::sleep(Duration::from_millis(1)).await;
    }
}

pub(crate) async fn run_operation(suite: &Value, test: &Value, backend: &Backend) -> Observed {
    let clock = ManualDeadlines::new();
    let runtime_settings = &suite["server"]["runtime"];
    let key_id = str_of(runtime_settings, "keyId");
    let secret = str_of(runtime_settings, "secret");
    let script = test["runtime"].as_array().cloned().unwrap_or_default();
    let never = script
        .iter()
        .position(|answer| answer.get("behavior").and_then(Value::as_str) == Some("never"));
    let script_len = script.len();
    let runtime = scripted_runtime::start(key_id, hex_bytes(secret), script).await;
    let origins: Vec<String> = suite["server"]["allowedOrigins"]
        .as_array()
        .map(|items| {
            items
                .iter()
                .filter_map(Value::as_str)
                .map(str::to_owned)
                .collect()
        })
        .unwrap_or_default();
    let driver = Driver::default();
    let mut builder = builder_with(&registrations(str_of(test, "registrations")), &driver)
        .runtime(RuntimeConfig::new(runtime.url.clone(), key_id, secret))
        .clock(Arc::clone(&clock) as _)
        .allowed_origins(origins);
    for member in test["guardFleet"].as_array().into_iter().flatten() {
        let member = member.as_str().unwrap_or_default();
        builder = builder.guard_fleet(
            member,
            RuntimeConfig::new(runtime.url.clone(), key_id, secret),
        );
    }
    let warm_up = test.get("warmUp").and_then(Value::as_bool) == Some(true);
    builder = builder.warm_up(warm_up);
    let store = match test.get("store") {
        Some(entries) => {
            let store = backend.fresh().await;
            seed(store.as_ref(), entries).await;
            Some(store)
        }
        None => None,
    };
    let audit: Arc<Mutex<Vec<Value>>> = Arc::default();
    let action_audit: Arc<Mutex<Vec<Value>>> = Arc::default();
    if let Some(store) = &store {
        let events = Arc::clone(&audit);
        let actions = Arc::clone(&action_audit);
        builder = builder
            .storage(Arc::clone(store))
            .on_submit_audit(move |event: &eachform_server::protocol::SubmitAuditEvent| {
                let value = serde_json::to_value(event)?;
                events.lock().map_err(|_| "audit lock")?.push(value);
                Ok(())
            })
            .on_audit(move |event: &eachform_server::protocol::ActionAuditEvent| {
                let value = serde_json::to_value(event)?;
                actions.lock().map_err(|_| "audit lock")?.push(value);
                Ok(())
            });
    }
    let index = test.get("installationIndex");
    if let Some(index) = index {
        let now = parse_utc_seconds(str_of(index, "now")).unwrap_or_else(|| panic!("now: {index}"));
        let mut options = InstallationIndexOptions::new(
            trust_root(str_of(index, "trustRoot")),
            str_of(index, "environmentId"),
        );
        options.refresh_interval_ms = Some(0);
        options.clock = Some(Arc::new(FixedWallClock(
            u64::try_from(now).unwrap_or(0) * 1000,
        )));
        builder = builder.installation_index(options);
    }
    let server = builder
        .build()
        .unwrap_or_else(|error| panic!("build: {error}"));
    if index.is_some() && test["call"].get("refreshInstallationIndex").is_none() {
        let _ = server.refresh_installation_index().await;
    }
    let mut observed = Observed::default();
    let cancel = Cancellation::new();
    let cancel_during = test["call"]["guard"]["cancel"].as_str() == Some("during");
    {
        let pending = call(&server, test, &mut observed, &cancel);
        tokio::pin!(pending);
        if let Some(never) = never {
            // An answer that never comes: cancel the call, or let its deadline elapse.
            tokio::select! {
                () = &mut pending => {}
                () = until_requests(&runtime, never + 1) => {
                    if cancel_during {
                        cancel.cancel();
                    } else {
                        clock.advance(NEVER_ADVANCE_MS);
                    }
                    pending.await;
                }
            }
        } else {
            // A host callback that never answers: let its deadline elapse once it started.
            tokio::select! {
                () = &mut pending => {}
                () = until_stalled(&driver) => {
                    clock.advance(NEVER_ADVANCE_MS);
                    pending.await;
                }
            }
        }
    }
    if warm_up {
        // The probe runs beside the call; its request may arrive after the call answered.
        until_requests(&runtime, script_len).await;
    }
    observed.requests = runtime.requests();
    if test.get("requestOrder").and_then(Value::as_str) == Some("path") {
        observed.requests.sort_by(|a, b| a.path.cmp(&b.path));
    }
    if let Some(store) = &store {
        observed.store = Some(dump(store.as_ref()).await);
        let events = audit
            .lock()
            .map(|events| events.clone())
            .unwrap_or_default();
        observed.audit = Some(Value::Array(events));
        let events = action_audit
            .lock()
            .map(|events| events.clone())
            .unwrap_or_default();
        observed.action_audit = Some(Value::Array(events));
    }
    observed.unexpected = runtime.unexpected();
    runtime.close();
    observed
}
